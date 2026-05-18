/**
 * Hybrid Similarity Module
 *
 * Provides project name validation for cache hits.
 * Combines Milvus embedding similarity with project-aware validation
 * to prevent cross-project cache pollution.
 *
 * Example:
 *   User: "Show CMDM bugs"
 *   Cached: "Show SFDC bugs" at 0.94 Milvus score
 *   → Project mismatch: user=[cmdm] vs cached=[sfdc]
 *   → Cache hit rejected, falls through to LLM verification
 */

import {
  extractProjectNamesFromText,
  extractTimePeriodFromText,
  initializeSemanticSimilarity,
  calculateCombinedSimilarity,
} from "./semantic-similarity";

// ============================================================================
// TYPES
// ============================================================================

export interface ProjectValidationResult {
  /** Whether project names match (or neither has projects) */
  projectMatch: boolean;
  /** Project names extracted from user's question */
  userProjects: string[];
  /** Project names extracted from cached question */
  cachedProjects: string[];
}

export interface ValidationResult extends ProjectValidationResult {
  /** Overall match result (project AND time) */
  match: boolean;
  /** Whether time periods match */
  timeMatch: boolean;
  /** Time period extracted from user's question (days as string or "NA") */
  userTimePeriod: string;
  /** Time period extracted from cached question (days as string or "NA") */
  cachedTimePeriod: string;
}

// ============================================================================
// PROJECT VALIDATION
// ============================================================================

/**
 * Validate project names match between user question and cached question
 *
 * Rules:
 * - Both empty → match (generic questions like "What is the weather?")
 * - One empty, other specific → NO match (generic↔specific rejected)
 * - Both have projects → SET EQUALITY required (same projects, any order)
 *   Single-project queries must NOT match multi-project cache entries.
 *
 * @param userQuestion - User's current question
 * @param cachedQuestion - Cached question being considered
 * @returns Validation result with project lists
 */
export function validateProjectMatch(
  userQuestion: string,
  cachedQuestion: string
): ProjectValidationResult {
  const userProjects = extractProjectNamesFromText(userQuestion);
  const cachedProjects = extractProjectNamesFromText(cachedQuestion);

  // Both empty = generic questions = match allowed
  if (userProjects.length === 0 && cachedProjects.length === 0) {
    return { projectMatch: true, userProjects, cachedProjects };
  }

  // One empty = one is generic, other is specific = NO MATCH
  if (userProjects.length === 0 || cachedProjects.length === 0) {
    return { projectMatch: false, userProjects, cachedProjects };
  }

  // Both have projects = SET EQUALITY (order-independent, case-insensitive)
  const userSet = new Set(userProjects.map(p => p.toLowerCase()));
  const cachedSet = new Set(cachedProjects.map(p => p.toLowerCase()));
  const setsEqual = userSet.size === cachedSet.size && [...userSet].every(p => cachedSet.has(p));

  return { projectMatch: setsEqual, userProjects, cachedProjects };
}

/**
 * Validate project names AND time periods match between user question and cached question
 *
 * Rules:
 * - Time periods must match exactly (no fuzzy matching)
 * - Project rules same as validateProjectMatch():
 *   - Both empty → match (generic questions like "What is the weather?")
 *   - One empty, other specific → NO match (generic↔specific rejected)
 *   - Both have projects → SET EQUALITY required (same projects, any order)
 *
 * @param userQuestion - User's current question
 * @param cachedQuestion - Cached question being considered
 * @returns Extended validation result with project + time matching
 */
export function validateProjectAndTimeMatch(
  userQuestion: string,
  cachedQuestion: string
): ValidationResult {
  // Extract project names (reuse existing logic)
  const userProjects = extractProjectNamesFromText(userQuestion);
  const cachedProjects = extractProjectNamesFromText(cachedQuestion);

  // Extract time periods (new logic)
  const userTimePeriod = extractTimePeriodFromText(userQuestion);
  const cachedTimePeriod = extractTimePeriodFromText(cachedQuestion);

  // Time period validation: Exact match required
  const timeMatch = userTimePeriod === cachedTimePeriod;

  // Project validation: Use same logic as validateProjectMatch()
  let projectMatch = false;

  // Both empty = generic questions = match allowed
  if (userProjects.length === 0 && cachedProjects.length === 0) {
    projectMatch = true;
  }
  // One empty = one is generic, other is specific = NO MATCH
  else if (userProjects.length === 0 || cachedProjects.length === 0) {
    projectMatch = false;
  }
  // Both have projects = SET EQUALITY (order-independent, case-insensitive)
  else {
    const userSet = new Set(userProjects.map(p => p.toLowerCase()));
    const cachedSet = new Set(cachedProjects.map(p => p.toLowerCase()));
    projectMatch = userSet.size === cachedSet.size && [...userSet].every(p => cachedSet.has(p));
  }

  // Overall match: BOTH project AND time must match
  const match = projectMatch && timeMatch;

  return {
    match,
    projectMatch,
    timeMatch,
    userProjects,
    cachedProjects,
    userTimePeriod,
    cachedTimePeriod,
  };
}

// ============================================================================
// RE-EXPORTS
// ============================================================================

// Re-export commonly used functions for convenience
export {
  extractProjectNamesFromText,
  extractTimePeriodFromText,
  initializeSemanticSimilarity,
  calculateCombinedSimilarity,
};
