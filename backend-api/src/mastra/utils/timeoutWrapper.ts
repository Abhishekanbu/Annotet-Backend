/**
 * Timeout protection for async operations with AbortSignal support.
 * Prevents hung requests and enables true cancellation.
 *
 * @module timeoutWrapper
 * @description Provides timeout wrappers for async operations with both modern (AbortSignal) and legacy (Promise.race) patterns
 */

/**
 * Options for timeout-protected operations.
 */
export interface TimeoutOptions {
  /** Timeout duration in milliseconds */
  timeoutMs: number;
  /** Operation name for error messages (optional) */
  operationName?: string;
  /** External AbortSignal for cascading cancellation (optional) */
  signal?: AbortSignal;
}

/**
 * Custom error type for timeout failures.
 * Distinguishes timeout errors from other operation failures.
 */
export class TimeoutError extends Error {
  constructor(message: string, public readonly operation: string) {
    super(message);
    this.name = 'TimeoutError';
    // Maintain proper stack trace for where our error was thrown (V8 only)
    if (Error.captureStackTrace) {
      Error.captureStackTrace(this, TimeoutError);
    }
  }
}

/**
 * Wraps an async operation with timeout protection and AbortSignal support.
 * Enables true cancellation of the underlying operation.
 *
 * @template T - Return type of the operation
 * @param operation - Async function that accepts AbortSignal
 * @param options - Timeout configuration
 * @returns Promise resolving to operation result
 * @throws {TimeoutError} If operation times out
 * @example
 * ```typescript
 * const result = await withTimeout(
 *   async (signal) => {
 *     const data = await fetchData(signal);
 *     return data;
 *   },
 *   {
 *     timeoutMs: 5000,
 *     operationName: 'fetchData'
 *   }
 * );
 * ```
 */
export async function withTimeout<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  options: TimeoutOptions
): Promise<T> {
  const { timeoutMs, operationName = 'Operation', signal: externalSignal } = options;

  // Create internal AbortController for timeout
  const controller = new AbortController();
  const timeoutId = setTimeout(() => {
    controller.abort();
  }, timeoutMs);

  // Link external signal if provided (for cascading cancellation)
  if (externalSignal) {
    if (externalSignal.aborted) {
      clearTimeout(timeoutId);
      throw new Error(`${operationName} aborted before start`);
    }

    const abortHandler = () => controller.abort();
    externalSignal.addEventListener('abort', abortHandler);

    // Cleanup listener after operation completes
    try {
      const result = await operation(controller.signal);
      clearTimeout(timeoutId);
      externalSignal.removeEventListener('abort', abortHandler);
      return result;
    } catch (error) {
      clearTimeout(timeoutId);
      externalSignal.removeEventListener('abort', abortHandler);

      if (controller.signal.aborted) {
        throw new TimeoutError(
          `${operationName} timed out after ${timeoutMs}ms`,
          operationName
        );
      }
      throw error;
    }
  }

  // No external signal - simpler path
  try {
    const result = await operation(controller.signal);
    clearTimeout(timeoutId);
    return result;
  } catch (error) {
    clearTimeout(timeoutId);

    if (controller.signal.aborted) {
      throw new TimeoutError(
        `${operationName} timed out after ${timeoutMs}ms`,
        operationName
      );
    }
    throw error;
  }
}

/**
 * Legacy wrapper for operations that don't support AbortSignal yet.
 * Falls back to Promise.race pattern.
 *
 * @template T - Return type of the operation
 * @param operation - Promise representing the operation
 * @param timeoutMs - Timeout duration in milliseconds
 * @param operationName - Operation name for error messages
 * @returns Promise resolving to operation result
 * @throws {TimeoutError} If operation times out
 * @example
 * ```typescript
 * const result = await withTimeoutLegacy(
 *   tool.execute({context: {...}}),
 *   30000,
 *   'MCP tool execution'
 * );
 * ```
 */
export async function withTimeoutLegacy<T>(
  operation: Promise<T>,
  timeoutMs: number,
  operationName: string = 'Operation'
): Promise<T> {
  return Promise.race([
    operation,
    new Promise<never>((_, reject) =>
      setTimeout(
        () => reject(new TimeoutError(`${operationName} timed out after ${timeoutMs}ms`, operationName)),
        timeoutMs
      )
    ),
  ]);
}

/**
 * Checks if an error is a TimeoutError.
 *
 * @param error - Error to check
 * @returns True if error is a TimeoutError
 * @example
 * ```typescript
 * try {
 *   await withTimeout(...);
 * } catch (error) {
 *   if (isTimeoutError(error)) {
 *     console.log('Operation timed out');
 *   }
 * }
 * ```
 */
export function isTimeoutError(error: unknown): error is TimeoutError {
  return error instanceof TimeoutError;
}
