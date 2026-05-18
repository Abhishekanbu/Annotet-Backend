/**
 * Unit Tests for Async File Utils Module
 *
 * Test Coverage:
 * - fileExists() (2 tests)
 * - readJsonFile() (3 tests)
 * - findFirstExistingPath() (3 tests)
 *
 * Total: 8 test cases
 *
 * @module asyncFileUtils.test
 */

import { describe, expect, it, beforeAll, afterAll } from "bun:test";
import { fileExists, readJsonFile, findFirstExistingPath } from "../asyncFileUtils";
import { writeFileSync, unlinkSync, mkdirSync, rmdirSync, existsSync } from "fs";
import { join } from "path";

describe("asyncFileUtils - Non-Blocking File Operations", () => {
  const testDir = join(process.cwd(), "test-temp-async-utils");
  const testFile = join(testDir, "test.json");
  const invalidFile = join(testDir, "invalid.json");

  beforeAll(() => {
    // Create test directory and files
    if (!existsSync(testDir)) {
      mkdirSync(testDir, { recursive: true });
    }
    writeFileSync(testFile, JSON.stringify({ test: "data", number: 42 }));
    writeFileSync(invalidFile, "not valid json {{{");
  });

  afterAll(() => {
    // Cleanup test directory and files
    try {
      if (existsSync(testFile)) unlinkSync(testFile);
      if (existsSync(invalidFile)) unlinkSync(invalidFile);
      if (existsSync(testDir)) rmdirSync(testDir);
    } catch (e) {
      console.warn("Cleanup error:", e);
    }
  });

  // ============================================================================
  // 1. fileExists() (2 tests)
  // ============================================================================
  describe("fileExists()", () => {
    it("should return true for existing file", async () => {
      const exists = await fileExists(testFile);
      expect(exists).toBe(true);
    });

    it("should return false for non-existing file", async () => {
      const exists = await fileExists("/nonexistent/file/path/test.txt");
      expect(exists).toBe(false);
    });
  });

  // ============================================================================
  // 2. readJsonFile() (3 tests)
  // ============================================================================
  describe("readJsonFile()", () => {
    it("should read and parse JSON file", async () => {
      interface TestData {
        test: string;
        number: number;
      }
      const data = await readJsonFile<TestData>(testFile);
      expect(data).not.toBe(null);
      expect(data?.test).toBe("data");
      expect(data?.number).toBe(42);
    });

    it("should return null for non-existing file", async () => {
      const data = await readJsonFile("/nonexistent.json");
      expect(data).toBe(null);
    });

    it("should return null for invalid JSON", async () => {
      const data = await readJsonFile(invalidFile);
      expect(data).toBe(null);
    });
  });

  // ============================================================================
  // 3. findFirstExistingPath() (3 tests)
  // ============================================================================
  describe("findFirstExistingPath()", () => {
    it("should return first existing path", async () => {
      const path = await findFirstExistingPath([
        "/nonexistent1.txt",
        testFile,
        "/nonexistent2.txt",
      ]);
      expect(path).toBe(testFile);
    });

    it("should return null if no paths exist", async () => {
      const path = await findFirstExistingPath([
        "/nonexistent1.txt",
        "/nonexistent2.txt",
        "/nonexistent3.txt",
      ]);
      expect(path).toBe(null);
    });

    it("should check paths in order and return first match", async () => {
      // Create two test files
      const file1 = join(testDir, "first.json");
      const file2 = join(testDir, "second.json");
      writeFileSync(file1, "{}");
      writeFileSync(file2, "{}");

      const path = await findFirstExistingPath([
        "/nonexistent.txt",
        file1,
        file2,
      ]);

      // Should return first match (file1), not second
      expect(path).toBe(file1);

      // Cleanup
      unlinkSync(file1);
      unlinkSync(file2);
    });
  });
});
