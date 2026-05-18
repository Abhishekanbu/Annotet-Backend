/**
 * Card Context Formatting Utilities
 * ==================================
 * Utilities for formatting card contexts into LLM prompts.
 * Extracted from followupApi.ts for reuse across multiple components.
 *
 * Used by:
 * - followupApi.ts - Follow-up questions endpoint
 * - agentsApi.ts - mode="card" context formatting
 * - steps.ts - StepGreetingResponse with card context
 */

import type { CardContext } from "../types/cardContext";
import { MAX_PROMPT_SIZE_CHARS } from "../types/cardContext";

// ====================================================================
// HELPER: CSV ESCAPING
// ====================================================================
/**
 * Escapes a value for CSV format (handles commas, quotes, newlines).
 * @param value - Value to escape
 * @returns Escaped string suitable for CSV
 */
export function escapeCSV(value: any): string {
  if (value == null) return "";
  const str = String(value);
  // If contains comma, quote, or newline, wrap in quotes and escape quotes
  if (str.includes(",") || str.includes('"') || str.includes("\n")) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

// ====================================================================
// HELPER: FORMAT CARD CONTEXT AS PROMPT
// ====================================================================
/**
 * Formats card contexts as RAW JSON for the LLM to parse.
 *
 * DESIGN CHANGE (2025-01-08):
 * Previously formatted cards into complex markdown with CSV tables.
 * Now passes raw JSON to preserve complete structure and let LLM
 * navigate it intelligently based on prompt instructions.
 *
 * Rationale:
 * - No information loss: Complete card structure preserved
 * - Structured data: LLM can navigate JSON natively
 * - Flexible extraction: LLM decides what's relevant based on user question
 * - Relies on comprehensive prompt instructions in PROMPT_DIRECT_QNA
 *
 * @param cards - Array of CardContext objects
 * @param maxSize - Maximum prompt size (kept for API compatibility, not used)
 * @param depth - Recursion depth (kept for API compatibility, not used)
 * @returns Raw JSON string of cards array
 */
export function formatCardContextPrompt(
  cards: CardContext[],
  maxSize?: number,  // Kept for backward compatibility
  depth?: number     // Kept for backward compatibility
): string {
  if (!cards || cards.length === 0) {
    return '[No card data available]';
  }

  // Pass raw JSON to LLM - let it parse based on prompt instructions
  // Pretty-print with 2-space indentation for readability
  return JSON.stringify(cards, null, 2);
}

// Note: truncatePromptRecursively() function removed as of 2025-01-08
// New design passes raw JSON without complex formatting or truncation logic
