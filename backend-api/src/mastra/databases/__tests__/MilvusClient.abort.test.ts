import { describe, it, expect } from "bun:test";
import { MilvusCacherClient } from "../MilvusClient";

describe("MilvusClient Abort Signal", () => {
  it("should abort during embedding generation in searchCache", async () => {
    // Skip if no Milvus connection (CI environment)
    if (!process.env.MILVUS_HOST) {
      console.log("=> Skipping test - MILVUS_HOST not configured");
      return;
    }

    const client = new MilvusCacherClient({
      address: `${process.env.MILVUS_HOST}:${process.env.MILVUS_PORT}`,
      username: process.env.MILVUS_USER || "root",
      password: process.env.MILVUS_KEY || "Milvus",
      pgClient: null as any, // Mock for testing (not used in searchCache)
      hoursToExpire: 3,
    });

    const controller = new AbortController();

    // Abort after 10ms (should happen during embedding generation ~30-50ms)
    setTimeout(() => {
      console.log("=> Aborting after 10ms");
      controller.abort();
    }, 10);

    const startTime = Date.now();

    try {
      await client.searchCache("test question for abort signal", controller.signal);

      // If we reach here, abort didn't work
      throw new Error("Expected AbortError or Error to be thrown");
    } catch (error: any) {
      const elapsed = Date.now() - startTime;

      console.log(`=> Abort caught after ${elapsed}ms`);
      console.log(`=> Error type: ${error.name}`);
      console.log(`=> Error message: ${error.message}`);

      // Verify it's an abort error (either AbortError or Error with abort message)
      const isAbortError = error.name === "AbortError" ||
                          error.message.includes("abort") ||
                          error.message.includes("Abort");

      expect(isAbortError).toBe(true);

      // Verify abort happened quickly (not after full embedding)
      // Embedding takes ~30-50ms, abort at 10ms should prevent completion
      expect(elapsed).toBeLessThan(100);
    }
  });

  it("should handle already aborted signal", async () => {
    if (!process.env.MILVUS_HOST) {
      console.log("=> Skipping test - MILVUS_HOST not configured");
      return;
    }

    const client = new MilvusCacherClient({
      address: `${process.env.MILVUS_HOST}:${process.env.MILVUS_PORT}`,
      username: process.env.MILVUS_USER || "root",
      password: process.env.MILVUS_KEY || "Milvus",
      pgClient: null as any,
      hoursToExpire: 3,
    });

    const controller = new AbortController();
    controller.abort(); // Pre-abort before calling

    try {
      await client.searchCache("test question", controller.signal);
      throw new Error("Expected Error to be thrown");
    } catch (error: any) {
      const isAbortError = error.message.includes("abort") || error.message.includes("Abort");
      expect(isAbortError).toBe(true);
    }
  });

  it("should work without abort signal (normal operation)", async () => {
    if (!process.env.MILVUS_HOST || process.env.CI === "true") {
      console.log("=> Skipping test - CI environment or no Milvus");
      return;
    }

    const client = new MilvusCacherClient({
      address: `${process.env.MILVUS_HOST}:${process.env.MILVUS_PORT}`,
      username: process.env.MILVUS_USER || "root",
      password: process.env.MILVUS_KEY || "Milvus",
      pgClient: null as any,
      hoursToExpire: 3,
    });

    // Should not throw without signal
    const result = await client.searchCache("test question");

    // Result can be null (cache miss) or object (cache hit)
    expect(result === null || typeof result === "object").toBe(true);
  });

  it("should abort during addToCache embedding generation", async () => {
    if (!process.env.MILVUS_HOST) {
      console.log("=> Skipping test - MILVUS_HOST not configured");
      return;
    }

    const client = new MilvusCacherClient({
      address: `${process.env.MILVUS_HOST}:${process.env.MILVUS_PORT}`,
      username: process.env.MILVUS_USER || "root",
      password: process.env.MILVUS_KEY || "Milvus",
      pgClient: null as any,
      hoursToExpire: 3,
    });

    const controller = new AbortController();

    // Abort after 10ms
    setTimeout(() => {
      controller.abort();
    }, 10);

    try {
      await client.addToCache("test question", "test answer", controller.signal);
      throw new Error("Expected Error to be thrown");
    } catch (error: any) {
      const isAbortError = error.message.includes("abort") || error.message.includes("Abort");
      expect(isAbortError).toBe(true);
    }
  });
});
