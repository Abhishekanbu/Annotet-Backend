/**
 * Comprehensive Unit Tests for Concurrency Utility
 *
 * Test Coverage:
 * 1. Result Ordering (CRITICAL) - Verify results[i] always corresponds to operations[i]
 * 2. Concurrency Enforcement - Verify max concurrent operations never exceeds limit
 * 3. Promise.allSettled Equivalence - Verify output format matches native implementation
 * 4. Error Isolation - Verify one failure doesn't affect others
 * 5. Edge Cases - Empty array, single operation, operations <= concurrency
 * 6. All Operations Fail - Verify graceful handling of complete failure
 * 7. Helper Functions - Verify utility functions work correctly
 */

import { describe, test, expect } from 'bun:test';
import {
  allSettledWithConcurrency,
  isFulfilled,
  isRejected,
  getSuccessfulResults,
  getFailureReasons,
  countResults,
} from '../concurrency';

/**
 * Helper function to create delays for testing timing and concurrency
 */
function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

describe('allSettledWithConcurrency', () => {
  // ============================================================================
  // Test 1: Result Ordering (MOST CRITICAL)
  // ============================================================================
  test('preserves result order regardless of completion order', async () => {
    const operations = [
      () => delay(100).then(() => 'first'),   // Completes 3rd (slowest)
      () => delay(50).then(() => 'second'),   // Completes 2nd
      () => delay(10).then(() => 'third'),    // Completes 1st (fastest)
      () => Promise.reject('error-fourth'),   // Fails immediately
      () => delay(30).then(() => 'fifth'),    // Completes between 1st and 2nd
    ];

    const results = await allSettledWithConcurrency(operations, { concurrency: 2 });

    // CRITICAL: Verify results array preserves original operation order
    expect(results).toHaveLength(5);

    // results[0] must be 'first', even though it completed last
    expect(results[0].status).toBe('fulfilled');
    expect((results[0] as PromiseFulfilledResult<string>).value).toBe('first');

    // results[1] must be 'second'
    expect(results[1].status).toBe('fulfilled');
    expect((results[1] as PromiseFulfilledResult<string>).value).toBe('second');

    // results[2] must be 'third', even though it completed first
    expect(results[2].status).toBe('fulfilled');
    expect((results[2] as PromiseFulfilledResult<string>).value).toBe('third');

    // results[3] must be the rejection
    expect(results[3].status).toBe('rejected');
    expect((results[3] as PromiseRejectedResult).reason).toBe('error-fourth');

    // results[4] must be 'fifth'
    expect(results[4].status).toBe('fulfilled');
    expect((results[4] as PromiseFulfilledResult<string>).value).toBe('fifth');
  });

  // ============================================================================
  // Test 2: Concurrency Enforcement
  // ============================================================================
  test('never exceeds concurrency limit', async () => {
    let currentlyRunning = 0;
    let maxConcurrent = 0;

    const operations = Array(10).fill(null).map((_, index) => async () => {
      currentlyRunning++;
      maxConcurrent = Math.max(maxConcurrent, currentlyRunning);

      // Simulate work
      await delay(50);

      currentlyRunning--;
      return `result-${index}`;
    });

    await allSettledWithConcurrency(operations, { concurrency: 3 });

    // CRITICAL: Verify concurrency was never exceeded
    expect(maxConcurrent).toBe(3);
    expect(currentlyRunning).toBe(0); // All operations completed
  });

  test('respects concurrency limit with varying operation durations', async () => {
    let currentlyRunning = 0;
    let maxConcurrent = 0;

    const durations = [100, 10, 80, 20, 60, 30, 40, 50]; // Varying durations

    const operations = durations.map(duration => async () => {
      currentlyRunning++;
      maxConcurrent = Math.max(maxConcurrent, currentlyRunning);

      await delay(duration);

      currentlyRunning--;
      return `done-${duration}`;
    });

    await allSettledWithConcurrency(operations, { concurrency: 4 });

    expect(maxConcurrent).toBe(4);
  });

  // ============================================================================
  // Test 3: Promise.allSettled Equivalence
  // ============================================================================
  test('produces same output format as Promise.allSettled', async () => {
    const operations = [
      () => Promise.resolve('success-1'),
      () => Promise.reject('error-1'),
      () => Promise.resolve(42),
      () => Promise.reject(new Error('test error')),
      () => Promise.resolve({ data: 'object' }),
    ];

    // Execute with our utility
    const queuedResults = await allSettledWithConcurrency(operations, { concurrency: 2 });

    // Execute with native Promise.allSettled for comparison
    const nativeResults = await Promise.allSettled(operations.map(op => op()));

    // Verify same number of results
    expect(queuedResults).toHaveLength(nativeResults.length);

    // Verify each result has same status
    queuedResults.forEach((queuedResult, index) => {
      const nativeResult = nativeResults[index];

      expect(queuedResult.status).toBe(nativeResult.status);

      if (queuedResult.status === 'fulfilled' && nativeResult.status === 'fulfilled') {
        expect(queuedResult.value).toEqual(nativeResult.value);
      } else if (queuedResult.status === 'rejected' && nativeResult.status === 'rejected') {
        // Note: Error objects may not be deeply equal, so we check type/message
        if (queuedResult.reason instanceof Error && nativeResult.reason instanceof Error) {
          expect(queuedResult.reason.message).toBe(nativeResult.reason.message);
        } else {
          expect(queuedResult.reason).toEqual(nativeResult.reason);
        }
      }
    });
  });

  // ============================================================================
  // Test 4: Error Isolation
  // ============================================================================
  test('one failure does not affect others', async () => {
    const operations = [
      () => Promise.resolve('a'),
      () => Promise.reject('error-1'),
      () => Promise.resolve('b'),
      () => Promise.reject('error-2'),
      () => Promise.resolve('c'),
      () => Promise.reject('error-3'),
    ];

    const results = await allSettledWithConcurrency(operations, { concurrency: 2 });

    // Verify we got results for all operations
    expect(results).toHaveLength(6);

    // Verify successes
    const succeeded = results.filter(r => r.status === 'fulfilled');
    expect(succeeded).toHaveLength(3);
    expect((succeeded[0] as PromiseFulfilledResult<string>).value).toBe('a');
    expect((succeeded[1] as PromiseFulfilledResult<string>).value).toBe('b');
    expect((succeeded[2] as PromiseFulfilledResult<string>).value).toBe('c');

    // Verify failures
    const failed = results.filter(r => r.status === 'rejected');
    expect(failed).toHaveLength(3);
  });

  test('errors are captured, not thrown', async () => {
    const operations = [
      () => Promise.reject(new Error('Critical error')),
      () => Promise.reject('String error'),
      () => Promise.reject({ code: 500, message: 'Object error' }),
    ];

    // This should NOT throw - errors should be captured
    await expect(
      allSettledWithConcurrency(operations, { concurrency: 2 })
    ).resolves.toBeDefined();

    const results = await allSettledWithConcurrency(operations, { concurrency: 2 });

    expect(results.every(r => r.status === 'rejected')).toBe(true);
  });

  // ============================================================================
  // Test 5: Edge Cases
  // ============================================================================
  test('handles empty array', async () => {
    const results = await allSettledWithConcurrency([], { concurrency: 3 });

    expect(results).toEqual([]);
    expect(results).toHaveLength(0);
  });

  test('handles single operation', async () => {
    const results = await allSettledWithConcurrency(
      [() => Promise.resolve('solo')],
      { concurrency: 3 }
    );

    expect(results).toHaveLength(1);
    expect(results[0].status).toBe('fulfilled');
    expect((results[0] as PromiseFulfilledResult<string>).value).toBe('solo');
  });

  test('handles single operation that fails', async () => {
    const results = await allSettledWithConcurrency(
      [() => Promise.reject('solo-error')],
      { concurrency: 3 }
    );

    expect(results).toHaveLength(1);
    expect(results[0].status).toBe('rejected');
    expect((results[0] as PromiseRejectedResult).reason).toBe('solo-error');
  });

  test('skips queue when operations <= concurrency', async () => {
    // With 2 operations and concurrency 5, queue optimization should kick in
    const operations = [
      () => Promise.resolve('a'),
      () => Promise.resolve('b'),
    ];

    const results = await allSettledWithConcurrency(operations, { concurrency: 5 });

    expect(results).toHaveLength(2);
    expect(results[0].status).toBe('fulfilled');
    expect(results[1].status).toBe('fulfilled');
  });

  // ============================================================================
  // Test 6: All Operations Fail
  // ============================================================================
  test('handles all operations failing', async () => {
    const operations = [
      () => Promise.reject('error-1'),
      () => Promise.reject('error-2'),
      () => Promise.reject('error-3'),
    ];

    const results = await allSettledWithConcurrency(operations, { concurrency: 2 });

    expect(results).toHaveLength(3);
    expect(results.every(r => r.status === 'rejected')).toBe(true);

    expect((results[0] as PromiseRejectedResult).reason).toBe('error-1');
    expect((results[1] as PromiseRejectedResult).reason).toBe('error-2');
    expect((results[2] as PromiseRejectedResult).reason).toBe('error-3');
  });

  // ============================================================================
  // Test 7: Helper Functions
  // ============================================================================
  describe('isFulfilled', () => {
    test('correctly identifies fulfilled results', () => {
      const fulfilled: PromiseFulfilledResult<string> = {
        status: 'fulfilled',
        value: 'test'
      };
      const rejected: PromiseRejectedResult = {
        status: 'rejected',
        reason: 'error'
      };

      expect(isFulfilled(fulfilled)).toBe(true);
      expect(isFulfilled(rejected)).toBe(false);
    });
  });

  describe('isRejected', () => {
    test('correctly identifies rejected results', () => {
      const fulfilled: PromiseFulfilledResult<string> = {
        status: 'fulfilled',
        value: 'test'
      };
      const rejected: PromiseRejectedResult = {
        status: 'rejected',
        reason: 'error'
      };

      expect(isRejected(rejected)).toBe(true);
      expect(isRejected(fulfilled)).toBe(false);
    });
  });

  describe('getSuccessfulResults', () => {
    test('extracts only successful values', async () => {
      const results = await allSettledWithConcurrency([
        () => Promise.resolve('a'),
        () => Promise.reject('error'),
        () => Promise.resolve('b'),
        () => Promise.reject('error2'),
        () => Promise.resolve('c'),
      ], { concurrency: 2 });

      const values = getSuccessfulResults(results);

      expect(values).toEqual(['a', 'b', 'c']);
      expect(values).toHaveLength(3);
    });

    test('returns empty array when all operations fail', async () => {
      const results = await allSettledWithConcurrency([
        () => Promise.reject('error-1'),
        () => Promise.reject('error-2'),
      ], { concurrency: 2 });

      const values = getSuccessfulResults(results);

      expect(values).toEqual([]);
    });
  });

  describe('getFailureReasons', () => {
    test('extracts only failure reasons', async () => {
      const results = await allSettledWithConcurrency([
        () => Promise.resolve('a'),
        () => Promise.reject('error-1'),
        () => Promise.resolve('b'),
        () => Promise.reject('error-2'),
      ], { concurrency: 2 });

      const reasons = getFailureReasons(results);

      expect(reasons).toEqual(['error-1', 'error-2']);
      expect(reasons).toHaveLength(2);
    });

    test('returns empty array when all operations succeed', async () => {
      const results = await allSettledWithConcurrency([
        () => Promise.resolve('a'),
        () => Promise.resolve('b'),
      ], { concurrency: 2 });

      const reasons = getFailureReasons(results);

      expect(reasons).toEqual([]);
    });
  });

  describe('countResults', () => {
    test('counts succeeded and failed operations correctly', async () => {
      const results = await allSettledWithConcurrency([
        () => Promise.resolve('a'),
        () => Promise.reject('error-1'),
        () => Promise.resolve('b'),
        () => Promise.reject('error-2'),
        () => Promise.resolve('c'),
      ], { concurrency: 2 });

      const counts = countResults(results);

      expect(counts.succeeded).toBe(3);
      expect(counts.failed).toBe(2);
      expect(counts.total).toBe(5);
    });
  });

  // ============================================================================
  // Test 8: Mixed Promise Types
  // ============================================================================
  test('handles both eager promises and lazy functions', async () => {
    // Mix of eager promises and lazy functions
    const eagerPromise = Promise.resolve('eager');

    const operations = [
      eagerPromise,                              // Eager promise
      () => Promise.resolve('lazy-1'),           // Lazy function
      Promise.resolve('eager-2'),                // Eager promise
      () => delay(10).then(() => 'lazy-2'),      // Lazy function with delay
    ];

    const results = await allSettledWithConcurrency(operations, { concurrency: 2 });

    expect(results).toHaveLength(4);
    expect(results.every(r => r.status === 'fulfilled')).toBe(true);
  });

  // ============================================================================
  // Test 9: Timeout Behavior
  // ============================================================================
  test('operations can timeout independently', async () => {
    const operations = [
      () => delay(50).then(() => 'fast'),
      () => new Promise((_, reject) => setTimeout(() => reject('timeout'), 100)),
      () => delay(50).then(() => 'also-fast'),
    ];

    const results = await allSettledWithConcurrency(operations, { concurrency: 2 });

    expect(results[0].status).toBe('fulfilled');
    expect(results[1].status).toBe('rejected');
    expect(results[2].status).toBe('fulfilled');
  });

  // ============================================================================
  // Test 10: Performance Validation
  // ============================================================================
  test('executes operations in batches based on concurrency', async () => {
    const startTime = Date.now();

    // 9 operations, each taking 100ms, with concurrency 3
    // Should complete in ~3 batches = 300ms (plus overhead)
    const operations = Array(9).fill(null).map(() => async () => {
      await delay(100);
      return 'done';
    });

    await allSettledWithConcurrency(operations, { concurrency: 3 });

    const duration = Date.now() - startTime;

    // Should take at least 300ms (3 batches × 100ms)
    expect(duration).toBeGreaterThanOrEqual(300);

    // Should take less than 500ms (allowing for overhead)
    expect(duration).toBeLessThan(500);
  });

  // ============================================================================
  // Test 11: Debug Mode
  // ============================================================================
  test('debug mode logs without affecting results', async () => {
    const operations = [
      () => Promise.resolve('a'),
      () => Promise.reject('error'),
      () => Promise.resolve('b'),
    ];

    // Should not throw even with debug enabled
    const results = await allSettledWithConcurrency(operations, {
      concurrency: 2,
      debug: true,
      operationName: 'test-operation'
    });

    expect(results).toHaveLength(3);
    expect(results[0].status).toBe('fulfilled');
    expect(results[1].status).toBe('rejected');
    expect(results[2].status).toBe('fulfilled');
  });
});
