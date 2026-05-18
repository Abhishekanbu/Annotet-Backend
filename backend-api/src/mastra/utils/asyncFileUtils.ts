/**
 * Async file operation utilities to prevent event loop blocking.
 * Drop-in replacements for fs sync operations.
 *
 * @module asyncFileUtils
 * @description Provides async alternatives to blocking sync file operations
 */

import { access, readFile, constants } from 'fs/promises';

/**
 * Checks if a file exists without blocking the event loop.
 *
 * @param path - Path to the file
 * @returns Promise resolving to true if file exists, false otherwise
 * @example
 * ```typescript
 * const exists = await fileExists('/path/to/file.json');
 * if (exists) {
 *   // File exists
 * }
 * ```
 */
export async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Reads and parses a JSON file asynchronously.
 *
 * @param path - Path to the JSON file
 * @returns Promise resolving to parsed JSON object or null on error
 * @template T - Type of the expected JSON structure
 * @example
 * ```typescript
 * interface Config {
 *   timeout: number;
 * }
 * const config = await readJsonFile<Config>('./config.json');
 * ```
 */
export async function readJsonFile<T = any>(path: string): Promise<T | null> {
  try {
    const content = await readFile(path, 'utf-8');
    return JSON.parse(content) as T;
  } catch (error) {
    console.warn(`[AsyncFileUtils] Failed to read ${path}:`, error instanceof Error ? error.message : String(error));
    return null;
  }
}

/**
 * Finds the first existing path from a list of possible paths.
 * Useful for checking multiple fallback locations for config files.
 *
 * @param paths - Array of paths to check in order
 * @returns Promise resolving to the first existing path or null if none exist
 * @example
 * ```typescript
 * const configPath = await findFirstExistingPath([
 *   './config.local.json',
 *   './config.json',
 *   '/etc/app/config.json'
 * ]);
 * ```
 */
export async function findFirstExistingPath(paths: string[]): Promise<string | null> {
  for (const path of paths) {
    if (await fileExists(path)) {
      return path;
    }
  }
  return null;
}
