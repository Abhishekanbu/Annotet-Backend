export interface StepTiming {
  stepStart: number; // Milliseconds (Date.now())
  stepEnd: number; // Milliseconds
  durationMs: number; // Computed duration
}

export type StepName =
  | "questClassify"
  | "questDecompose"
  | "toolSelectionAndCall"
  | "individualResponse"
  | "finalAnswer";

export interface LatencyBreakdown {
  requestReceived: number;
  cacheCheckStart?: number;
  cacheCheckEnd?: number;
  cacheHit: boolean;
  workflowStart?: number;
  workflowEnd?: number; // When workflow processing completes (before streaming)
  firstChunkSent?: number;
  lastChunkSent?: number;
  requestComplete: number;

  // FIXED (Issue #6): Error tracking
  error?: {
    occurred: boolean;
    message?: string;
    timestamp?: number;
    phase?: 'cache' | 'workflow' | 'streaming';  // Where error happened
  };

  steps: Record<StepName, StepTiming>;
}

export interface LatencyMetrics {
  totalLatencyMs: number;
  timeToFirstByteMs: number | null;
  cacheLatencyMs: number | null;
  workflowLatencyMs: number | null;
  streamingDurationMs: number | null;
  setupOverheadMs: number | null; // Time between cache check and workflow start (e.g., getAllowedToolsList)

  // FIXED (Issue #6): Error tracking in metrics
  error?: {
    occurred: boolean;
    message?: string;
    timestamp?: number;
    phase?: 'cache' | 'workflow' | 'streaming';
  };
  errorLatencyMs: number | null;
}
