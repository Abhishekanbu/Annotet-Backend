/**
 * Question Generation Helper Utilities
 *
 * This module provides wrapper functions for LLM-based question generation
 * with timeout, retry logic, and fallback handling.
 *
 * Created: 2026-01-05
 * Purpose: Fix P1 Issue #4-5 - Add timeouts to LLM question generation
 *
 * @module questionGenerationHelper
 */

import { generateText } from "ai";
import { getModelForAgent } from "../agents/agents";
import { withTimeout, TimeoutError } from "./timeoutWrapper";

/**
 * Configuration options for question generation
 */
export interface QuestionGenerationOptions {
  /** The prompt to send to the LLM */
  prompt: string;

  /** Maximum number of tokens in the response (default: 100) */
  maxTokens?: number;

  /** Temperature for response creativity (default: 0.7) */
  temperature?: number;

  /** Timeout in milliseconds (default: 8000ms = 8 seconds) */
  timeoutMs?: number;

  /** Fallback question to return if generation fails */
  fallbackQuestion?: string | null;

  /** Context label for logging (e.g., "PerformanceAppInfo") */
  contextLabel?: string;
}

/**
 * Generate a question with timeout protection using AbortController
 *
 * This function wraps the AI SDK's generateText() with a timeout mechanism
 * to prevent indefinite hangs. If the LLM call exceeds the timeout, it will
 * be aborted and the fallback question (if provided) will be returned.
 *
 * @param options - Question generation configuration
 * @returns Generated question text, fallback, or null
 *
 * @example
 * ```typescript
 * const question = await generateQuestionWithTimeout({
 *   prompt: "Generate a question about application performance...",
 *   maxTokens: 100,
 *   temperature: 0.7,
 *   timeoutMs: 20000,
 *   fallbackQuestion: "What is the performance status?",
 *   contextLabel: "PerformanceAppInfo"
 * });
 * ```
 */
export async function generateQuestionWithTimeout(
  options: QuestionGenerationOptions
): Promise<string | null> {
  const {
    prompt,
    timeoutMs = 12000, // 12 second timeout per attempt (gateway limit requires fast completion)
    fallbackQuestion = null,
    contextLabel = 'question',
  } = options;

  try {
    // Get the model (Gemini 2.5 Flash by default)
    const model = getModelForAgent("gemini-2.5-flash");

    // Use withTimeout utility for proper AbortSignal handling
    const text = await withTimeout(
      async (signal: AbortSignal) => {
        const result = await generateText({
          model,
          prompt,
          abortSignal: signal, // ✅ Timeout support via AbortSignal
        });
        return result.text.trim();
      },
      {
        timeoutMs,
        operationName: `QuestionGen:${contextLabel}`,
      }
    );

    return text;

  } catch (error: any) {
    // Log appropriate error
    if (error.name === 'TimeoutError') {
      console.error(`[QuestionGen] ${contextLabel} - TIMEOUT after ${timeoutMs}ms`);
    } else {
      console.error(`[QuestionGen] ${contextLabel} - Error: ${error.message}`);
    }

    // Return fallback if provided, otherwise null
    return fallbackQuestion;
  }
}

/**
 * Generate a question with retry logic for transient failures
 *
 * This function extends generateQuestionWithTimeout() by adding exponential
 * backoff retry logic. Useful for handling transient API failures like rate
 * limits or temporary network issues.
 *
 * @param options - Question generation configuration
 * @param maxRetries - Maximum number of retry attempts (default: 2)
 * @returns Generated question text, fallback, or null
 *
 * @example
 * ```typescript
 * const question = await generateQuestionWithRetry({
 *   prompt: "What are the key vulnerability trends?",
 *   fallbackQuestion: "What vulnerabilities were found?",
 *   contextLabel: "VulnerabilityTrends"
 * }, 2); // Will retry up to 2 times
 * ```
 *
 * Retry Schedule (with 20s timeout per attempt):
 * - Attempt 1: Immediate (up to 20s)
 * - Attempt 2: After 500ms delay (2^0 * 500ms)
 * - Attempt 3: After 1s delay (2^1 * 500ms)
 * - Attempt 4: After 2s delay (2^2 * 500ms)
 * Total max time: ~83.5s (4 attempts × 20s + delays)
 */
export async function generateQuestionWithRetry(
  options: QuestionGenerationOptions,
  maxRetries: number = 1  // 1 retry = max 2 attempts × 12s = ~24s max
): Promise<string | null> {
  let lastError: Error | null = null;

  // Try up to (maxRetries + 1) times (initial attempt + retries)
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      // Attempt to generate question
      const result = await generateQuestionWithTimeout(options);

      // If we got a result (even fallback), return it
      if (result !== null) {
        if (attempt > 0) {
          console.log(`[QuestionGen] ${options.contextLabel || 'question'} - Succeeded on retry ${attempt}`);
        }
        return result;
      }

      // If result is null and we have retries left, treat as error and retry
      if (attempt < maxRetries) {
        throw new Error('Generation returned null');
      }

      // Out of retries, return null
      return null;

    } catch (error: any) {
      lastError = error;

      // If we have retries left, wait and try again
      if (attempt < maxRetries) {
        // Reduced backoff: 500ms, 1s, 2s (faster retries to prioritize LLM responses)
        const delayMs = Math.pow(2, attempt) * 500;
        console.log(
          `[QuestionGen] ${options.contextLabel || 'question'} - ` +
          `Retry ${attempt + 1}/${maxRetries} after ${delayMs}ms delay...`
        );

        // Wait before retrying
        await new Promise(resolve => setTimeout(resolve, delayMs));
      }
    }
  }

  // All retries exhausted
  console.error(
    `[QuestionGen] ${options.contextLabel || 'question'} - ` +
    `Failed after ${maxRetries} retries:`,
    lastError?.message
  );

  // Return fallback if provided
  return options.fallbackQuestion || null;
}

/**
 * Batch generate multiple questions with individual timeouts
 *
 * This function generates multiple questions in parallel using Promise.allSettled,
 * ensuring that one failing question doesn't block others. Each question has its
 * own independent timeout.
 *
 * @param questionConfigs - Array of question generation configurations
 * @returns Array of results (fulfilled or rejected)
 *
 * @example
 * ```typescript
 * const results = await batchGenerateQuestions([
 *   {
 *     prompt: "Generate app info question...",
 *     fallbackQuestion: "What is the app status?",
 *     contextLabel: "AppInfo"
 *   },
 *   {
 *     prompt: "Generate metrics question...",
 *     fallbackQuestion: "What are the key metrics?",
 *     contextLabel: "Metrics"
 *   }
 * ]);
 *
 * // results[0].status === "fulfilled" ? results[0].value : results[0].reason
 * ```
 */
export async function batchGenerateQuestions(
  questionConfigs: QuestionGenerationOptions[]
): Promise<PromiseSettledResult<string | null>[]> {
  const promises = questionConfigs.map(config =>
    generateQuestionWithRetry(config)
  );

  return Promise.allSettled(promises);
}

/**
 * Extract successful results from batch generation
 *
 * Helper function to filter out failed question generations and return
 * only the successful ones.
 *
 * @param results - Results from batchGenerateQuestions()
 * @returns Array of successfully generated questions (null values removed)
 *
 * @example
 * ```typescript
 * const results = await batchGenerateQuestions(configs);
 * const questions = extractSuccessfulQuestions(results);
 * // questions = ["Question 1", "Question 2", ...] (no nulls)
 * ```
 */
export function extractSuccessfulQuestions(
  results: PromiseSettledResult<string | null>[]
): string[] {
  return results
    .filter(
      (result): result is PromiseFulfilledResult<string> =>
        result.status === 'fulfilled' && result.value !== null
    )
    .map(result => result.value);
}
