/**
 * Test Setup File
 *
 * This file is loaded before tests run via --preload flag.
 * Use it to set up global test configuration and mocks.
 */

// Suppress console output during tests unless DEBUG is set
if (!process.env.DEBUG) {
  const originalConsole = { ...console };

  // Keep error and warn for important messages
  global.console = {
    ...console,
    log: () => {},
    debug: () => {},
    info: () => {},
    // Preserve error and warn for test debugging
    error: originalConsole.error,
    warn: originalConsole.warn,
  } as Console;
}

// Set default test environment variables
process.env.NODE_ENV = process.env.NODE_ENV || 'test';

// Default timeout for integration tests
export const INTEGRATION_TEST_TIMEOUT = 120000; // 2 minutes

// Test utility exports
export const TEST_CONFIG = {
  API_URL: process.env.API_URL || 'http://localhost:4000',
  SKIP_INTEGRATION: process.env.RUN_INTEGRATION_TESTS !== 'true',
  VERBOSE: !!process.env.DEBUG,
};

// Helper to conditionally skip integration tests
export function skipIntegration(testFn: () => void | Promise<void>) {
  if (TEST_CONFIG.SKIP_INTEGRATION) {
    return () => {}; // No-op
  }
  return testFn;
}

// Mock factory helpers
export const createMockResponse = (status: number, data: unknown) => ({
  status,
  ok: status >= 200 && status < 300,
  json: async () => data,
  text: async () => JSON.stringify(data),
});

export const createMockTableData = (headers: string[], rows: Record<string, unknown>[]) => ({
  format: 'table',
  headers,
  rows,
});

export const createMockChartData = (chartType: string, labels: string[], values: number[]) => ({
  format: 'chart',
  chartType,
  labels,
  values,
});
