/**
 * Concurrency Control Utility
 *
 * Drop-in replacement for Promise.allSettled() with configurable concurrency limiting.
 * Uses p-limit library for queue management.
 *
 * Key Features:
 * - Preserves result ordering (results[i] always corresponds to operations[i])
 * - Lazy evaluation via arrow functions (() => Promise<T>)
 * - Graceful degradation (partial failures don't block other operations)
 * - Zero breaking changes (returns standard PromiseSettledResult<T>[] format)
 *
 * @example
 * ```typescript
 * import { allSettledWithConcurrency } from './concurrency';
 *
 * // Instead of:
 * const results = await Promise.allSettled([
 *   getAppInfo(),
 *   getMetrics(),
 *   getQuality(),
 * ]);
 *
 * // Use:
 * const results = await allSettledWithConcurrency([
 *   () => getAppInfo(),
 *   () => getMetrics(),
 *   () => getQuality(),
 * ], { concurrency: 3 });
 *
 * // Result format is identical to Promise.allSettled()
 * const cmdbRaw = results[0].status === 'fulfilled'
 *   ? results[0].value
 *   : { error: "CMDB data unavailable" };
 * ```
 */

import pLimit from 'p-limit';

/**
 * Type definition for operation input - can be either a Promise or a function that returns a Promise
 */
export type PromiseOrFactory<T> = Promise<T> | (() => Promise<T>);

/**
 * Options for concurrency control
 */
export interface ConcurrencyOptions {
  /**
   * Maximum number of concurrent operations (default: 3)
   */
  concurrency?: number;

  /**
   * Optional name for debugging/logging purposes
   */
  operationName?: string;

  /**
   * Enable debug logging
   */
  debug?: boolean;
}

/**
 * Internal type for tracking operation results with their original indices
 */
interface IndexedResult<T> {
  index: number;
  result: PromiseSettledResult<T>;
}

/**
 * Execute an array of Promise-returning operations with concurrency limiting.
 * Preserves result ordering regardless of completion order.
 *
 * @param operations - Array of operations (Promise or () => Promise)
 * @param options - Concurrency control options
 * @returns Promise resolving to array of PromiseSettledResult (same format as Promise.allSettled)
 *
 * @example
 * ```typescript
 * const results = await allSettledWithConcurrency([
 *   () => fetchData1(),
 *   () => fetchData2(),
 *   () => fetchData3(),
 * ], { concurrency: 2 });
 *
 * // results[0] always corresponds to fetchData1(), regardless of which completed first
 * ```
 */
export async function allSettledWithConcurrency<T>(
  operations: Array<PromiseOrFactory<T>>,
  options: ConcurrencyOptions = {}
): Promise<PromiseSettledResult<T>[]> {
  const {
    concurrency = 3,
    operationName = 'operation',
    debug = false,
  } = options;

  // Edge case 1: Empty array
  if (operations.length === 0) {
    if (debug) {
      console.log(`[allSettledWithConcurrency] Empty operations array for ${operationName}`);
    }
    return [];
  }

  // Edge case 2: Single operation (skip queue overhead)
  if (operations.length === 1) {
    if (debug) {
      console.log(`[allSettledWithConcurrency] Single operation for ${operationName}, executing directly`);
    }
    const operation = operations[0]!;
    const promise = typeof operation === 'function' ? operation() : operation;
    return Promise.allSettled([promise]);
  }

  // Edge case 3: Operations <= concurrency (no benefit from queueing)
  if (operations.length <= concurrency) {
    if (debug) {
      console.log(`[allSettledWithConcurrency] ${operations.length} operations <= concurrency ${concurrency} for ${operationName}, executing without queue`);
    }
    const promises = operations.map(op => typeof op === 'function' ? op() : op);
    return Promise.allSettled(promises);
  }

  // Main path: Use p-limit for concurrency control
  if (debug) {
    console.log(`[allSettledWithConcurrency] Executing ${operations.length} operations with concurrency ${concurrency} for ${operationName}`);
  }

  const limit = pLimit(concurrency);

  // Step 1: Tag each operation with its original index
  const indexedOperations = operations.map((operation, index) => ({
    index,
    operation,
  }));

  // Step 2: Wrap each operation with p-limit and error handling
  const wrappedOperations = indexedOperations.map(({ index, operation }) =>
    limit(async (): Promise<IndexedResult<T>> => {
      try {
        if (debug) {
          console.log(`[allSettledWithConcurrency] Starting operation ${index} for ${operationName}`);
        }

        // Execute the operation (lazy evaluation if it's a function)
        const promise = typeof operation === 'function' ? operation() : operation;
        const value = await promise;

        if (debug) {
          console.log(`[allSettledWithConcurrency] Operation ${index} succeeded for ${operationName}`);
        }

        return {
          index,
          result: { status: 'fulfilled', value } as PromiseFulfilledResult<T>,
        };
      } catch (error) {
        if (debug) {
          console.log(`[allSettledWithConcurrency] Operation ${index} failed for ${operationName}:`, error);
        }

        return {
          index,
          result: { status: 'rejected', reason: error } as PromiseRejectedResult,
        };
      }
    })
  );

  // Step 3: Wait for all operations to complete (p-limit ensures queue drains)
  const unsortedResults = await Promise.all(wrappedOperations);

  // Step 4: Sort by original index to preserve order
  unsortedResults.sort((a, b) => a.index - b.index);

  // Step 5: Strip indices and return results in Promise.allSettled format
  const results = unsortedResults.map(({ result }) => result);

  if (debug) {
    const succeeded = results.filter(r => r.status === 'fulfilled').length;
    const failed = results.filter(r => r.status === 'rejected').length;
    console.log(`[allSettledWithConcurrency] Completed ${operationName}: ${succeeded} succeeded, ${failed} failed`);
  }

  return results;
}

/**
 * Type guard to check if a PromiseSettledResult is fulfilled
 *
 * @example
 * ```typescript
 * const results = await allSettledWithConcurrency([...], { concurrency: 3 });
 *
 * if (isFulfilled(results[0])) {
 *   console.log(results[0].value); // TypeScript knows this is safe
 * }
 * ```
 */
export function isFulfilled<T>(
  result: PromiseSettledResult<T>
): result is PromiseFulfilledResult<T> {
  return result.status === 'fulfilled';
}

/**
 * Type guard to check if a PromiseSettledResult is rejected
 *
 * @example
 * ```typescript
 * const results = await allSettledWithConcurrency([...], { concurrency: 3 });
 *
 * if (isRejected(results[0])) {
 *   console.error('Operation failed:', results[0].reason);
 * }
 * ```
 */
export function isRejected<T>(
  result: PromiseSettledResult<T>
): result is PromiseRejectedResult {
  return result.status === 'rejected';
}

/**
 * Extract all successful values from PromiseSettledResult array
 *
 * @example
 * ```typescript
 * const results = await allSettledWithConcurrency([...], { concurrency: 3 });
 * const successfulValues = getSuccessfulResults(results);
 * // successfulValues only contains values from fulfilled promises
 * ```
 */
export function getSuccessfulResults<T>(
  results: PromiseSettledResult<T>[]
): T[] {
  return results
    .filter(isFulfilled)
    .map(result => result.value);
}

/**
 * Extract all failure reasons from PromiseSettledResult array
 *
 * @example
 * ```typescript
 * const results = await allSettledWithConcurrency([...], { concurrency: 3 });
 * const failures = getFailureReasons(results);
 *
 * if (failures.length > 0) {
 *   console.error('Some operations failed:', failures);
 * }
 * ```
 */
export function getFailureReasons<T>(
  results: PromiseSettledResult<T>[]
): unknown[] {
  return results
    .filter(isRejected)
    .map(result => result.reason);
}

/**
 * Count successful and failed operations
 *
 * @example
 * ```typescript
 * const results = await allSettledWithConcurrency([...], { concurrency: 3 });
 * const { succeeded, failed } = countResults(results);
 * console.log(`${succeeded} succeeded, ${failed} failed`);
 * ```
 */
export function countResults<T>(
  results: PromiseSettledResult<T>[]
): { succeeded: number; failed: number; total: number } {
  const succeeded = results.filter(isFulfilled).length;
  const failed = results.filter(isRejected).length;

  return {
    succeeded,
    failed,
    total: results.length,
  };
}
