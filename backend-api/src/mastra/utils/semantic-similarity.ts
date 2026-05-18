/**
 * Semantic Similarity Utilities for Regeneration Detection
 *
 * Provides robust word-based similarity detection without expensive embedding API calls.
 * Optimized for the Demo domain with project name awareness and intent matching.
 *
 * Features:
 * - Punctuation and special character handling
 * - Basic stemming (suffix stripping)
 * - Domain-specific synonyms
 * - Project name detection (high weight) - dynamically loaded from projectMapping.json
 * - Intent word matching
 * - N-gram phrase matching
 * - Fuzzy matching for typos
 * - Combined similarity scoring
 */

import * as fs from "fs";
import * as path from "path";
import type { ProjectMappingConfig } from "../types/projectMapping";

// ============================================================================
// PROJECT MAPPING CACHE (Prevents repeated file reads)
// ============================================================================

interface ProjectMappingCache {
  projectNames: Set<string>;           // All canonical project names
  synonymToCanonical: Map<string, string>;  // synonym -> canonical name
  allTerms: Set<string>;               // All project names + synonyms (for quick lookup)
  lastModTime: number;
  path: string;
}

let projectMappingCache: ProjectMappingCache | null = null;

// ============================================================================
// EAGER CACHE INITIALIZATION (P0 FIX for Pattern Bypass)
// ============================================================================
// Problem: extractProjectNamesFromText() is SYNCHRONOUS and uses getCachedProjectTerms()
// which returns DEFAULTS if cache isn't initialized. This causes bypass to fail for
// queries like "snyk vulnerability for bookfairs ca" because "bookfairs ca" isn't in defaults.
//
// Solution: Initialize cache at module load time using a promise that resolves when ready.
// This ensures the cache is populated BEFORE any bypass checks occur.
// ============================================================================

let cacheInitPromise: Promise<ProjectMappingCache> | null = null;
let cacheInitialized = false;

/**
 * Ensure project mapping cache is loaded (lazy singleton pattern)
 * Returns immediately if already initialized, otherwise triggers load
 */
function ensureCacheLoaded(): Promise<ProjectMappingCache> {
  if (!cacheInitPromise) {
    cacheInitPromise = loadProjectNamesFromMapping();
  }
  return cacheInitPromise;
}

// Eagerly initialize cache at module load (non-blocking)
// This runs when the module is first imported, ensuring cache is ready
// before any bypass checks occur in the workflow
ensureCacheLoaded()
  .then((cache) => {
    cacheInitialized = true;
    console.log(`[SemanticSimilarity] ✅ Project cache pre-initialized: ${cache.projectNames.size} projects, ${cache.synonymToCanonical.size} synonyms`);
  })
  .catch((err) => {
    console.warn('[SemanticSimilarity] ⚠️ Failed to pre-initialize cache, using defaults:', err?.message || err);
  });

/**
 * Load project names and synonyms from projectMapping.json
 * Uses caching to avoid repeated file reads
 */
async function loadProjectNamesFromMapping(): Promise<ProjectMappingCache> {
  // Try multiple possible paths
  const possiblePaths = [
    process.env.PROJECT_NAME_MAPPING_PATH,
    "src/data/projectMapping.json",
    "./src/data/projectMapping.json",
    "../data/projectMapping.json",
    path.join(process.cwd(), "src/data/projectMapping.json"),
  ].filter(Boolean) as string[];

  // Find first existing path
  let mappingPath: string | null = null;
  for (const p of possiblePaths) {
    try {
      await fs.promises.access(p, fs.constants.R_OK);
      mappingPath = p;
      break;
    } catch {
      // Try next path
    }
  }

  if (!mappingPath) {
    console.warn('[SemanticSimilarity] Project mapping file not found, using defaults');
    return getDefaultProjectMapping();
  }

  try {
    const stats = await fs.promises.stat(mappingPath);

    // Cache hit check
    if (
      projectMappingCache &&
      projectMappingCache.path === mappingPath &&
      stats.mtimeMs <= projectMappingCache.lastModTime
    ) {
      return projectMappingCache;
    }

    // Load and parse
    const content = await fs.promises.readFile(mappingPath, 'utf-8');
    const mapping: ProjectMappingConfig = JSON.parse(content);

    // Build lookup structures
    const projectNames = new Set<string>();
    const synonymToCanonical = new Map<string, string>();
    const allTerms = new Set<string>();

    for (const [canonicalName, entry] of Object.entries(mapping)) {
      // Add canonical name
      const normalizedCanonical = canonicalName.toLowerCase();
      projectNames.add(normalizedCanonical);
      allTerms.add(normalizedCanonical);

      // Add all synonyms
      if (entry.synonyms && Array.isArray(entry.synonyms)) {
        for (const synonym of entry.synonyms) {
          const normalizedSynonym = synonym.toLowerCase();
          synonymToCanonical.set(normalizedSynonym, normalizedCanonical);
          allTerms.add(normalizedSynonym);
        }
      }
    }

    // Update cache
    projectMappingCache = {
      projectNames,
      synonymToCanonical,
      allTerms,
      lastModTime: stats.mtimeMs,
      path: mappingPath,
    };

    console.log(`[SemanticSimilarity] Loaded ${projectNames.size} projects, ${synonymToCanonical.size} synonyms from ${mappingPath}`);

    return projectMappingCache;
  } catch (error) {
    console.error('[SemanticSimilarity] Error loading project mapping:', error);
    return getDefaultProjectMapping();
  }
}

/**
 * Get default project mapping (fallback if file not found)
 */
function getDefaultProjectMapping(): ProjectMappingCache {
  const defaultProjects = [
    'cmdm', 'cptk', 'sfdc', 'bfca', 'core', 'fairs', 'bookfairs',
    'demo', 'sonarqube', 'sonar', 'snyk', 'datadog', 'jira',
    'servicenow', 'qualys', 'opsgenie', 'statuspage', 'site247',
    'nwri', 'ewallet', 'fusion', 'kafka', 'kong', 'pmdm'
  ];

  const projectNames = new Set(defaultProjects);
  const synonymToCanonical = new Map<string, string>();
  const allTerms = new Set(defaultProjects);

  return {
    projectNames,
    synonymToCanonical,
    allTerms,
    lastModTime: 0,
    path: '',
  };
}

/**
 * Synchronous access to cached project names (for non-async contexts)
 * Falls back to defaults if cache not initialized
 *
 * NOTE: With eager initialization, this should rarely hit the fallback path.
 * If you see "using defaults" warnings, the cache hasn't finished loading yet.
 */
function getCachedProjectTerms(): Set<string> {
  if (projectMappingCache) {
    return projectMappingCache.allTerms;
  }
  // Log warning if falling back to defaults (helps debug bypass failures)
  if (!cacheInitialized) {
    console.warn('[SemanticSimilarity] getCachedProjectTerms() called before cache initialized - using defaults');
  }
  return getDefaultProjectMapping().allTerms;
}

/**
 * Normalize a project name to its canonical form
 * Returns original if no mapping found
 */
function normalizeProjectName(name: string): string {
  if (!projectMappingCache) return name.toLowerCase();

  const normalized = name.toLowerCase();

  // Check if it's already canonical
  if (projectMappingCache.projectNames.has(normalized)) {
    return normalized;
  }

  // Check synonyms
  const canonical = projectMappingCache.synonymToCanonical.get(normalized);
  return canonical || normalized;
}

// ============================================================================
// CONFIGURATION
// ============================================================================

/**
 * Comprehensive stop words list (excluded from similarity matching)
 */
const STOP_WORDS = new Set([
  // Articles & determiners
  'the', 'a', 'an', 'this', 'that', 'these', 'those',
  // Prepositions
  'in', 'on', 'at', 'to', 'for', 'of', 'with', 'by', 'from', 'into', 'about',
  // Conjunctions
  'and', 'or', 'but', 'nor', 'so', 'yet',
  // Pronouns
  'i', 'me', 'my', 'you', 'your', 'he', 'she', 'it', 'we', 'they', 'them',
  // Question words (common in queries)
  'what', 'how', 'when', 'where', 'why', 'which', 'who', 'whom',
  // Common verbs
  'is', 'are', 'was', 'were', 'be', 'been', 'being', 'have', 'has', 'had',
  'do', 'does', 'did', 'will', 'would', 'could', 'should', 'can', 'may', 'might',
  'get', 'got', 'give', 'gave', 'show', 'tell', 'see', 'look',
  // Common adverbs
  'very', 'really', 'just', 'also', 'only', 'even', 'still', 'already',
  // Filler words
  'please', 'thanks', 'thank', 'hi', 'hello', 'hey',
  // Domain-specific words that should NOT be extracted as project names
  // These commonly appear in queries but also exist in multi-word project names
  // e.g. "data" from "data lake engineering", "common" from "is common services"
  // Multi-word projects still match via the multi-word check (line 872-877)
  'data', 'metrics', 'sprint', 'sprints', 'velocity', 'code', 'quality',
  'info', 'information', 'details', 'report', 'reports', 'status', 'summary',
  'overview', 'analysis', 'analytics', 'dashboard', 'performance', 'bugs',
  'issues', 'vulnerability', 'vulnerabilities', 'security', 'server', 'servers',
  'service', 'services', 'system', 'systems', 'application', 'applications',
  'app', 'apps', 'project', 'projects', 'team', 'teams', 'common',
  // Severity/priority words
  'critical', 'high', 'medium', 'low', 'blocker', 'major', 'minor',
  // Superlatives and ranking words
  'slowest', 'fastest', 'worst', 'best', 'top', 'bottom', 'most', 'least',
  'highest', 'lowest', 'recent', 'latest', 'new', 'old', 'all', 'every',
  // Additional domain words
  'defect', 'defects', 'incident', 'incidents', 'outage', 'outages',
  'latency', 'coverage', 'rating', 'ratings', 'trend', 'trends',
]);

/**
 * Common English words that appear as components of multi-word project synonyms
 * but should NEVER be treated as standalone project name matches.
 * Used to guard the word-level fallback fuzzy matching in extractMetadataFromQuestion()
 * against partial-match false positives (e.g., "customer" → "customer mdm").
 */
const COMMON_ENGLISH_WORDS = new Set([
  'adapter', 'adjustments', 'amazon', 'asset', 'book',
  'bridge', 'broker', 'canada', 'chair', 'classroom', 'cloud', 'clubs',
  'content', 'core', 'corp', 'customer',
  'data', 'education', 'engineering', 'enterprise',
  'financials', 'florida', 'folder', 'frontend', 'fusion',
  'gen2', 'handler', 'hot',
  'import', 'initiative', 'integration',
  'jobs', 'kit', 'lake', 'lifecycle',
  'magazines', 'management', 'master', 'mercury', 'message', 'middleware', 'mongo',
  'online', 'oracle', 'order', 'orphan',
  'payment', 'person', 'pipeline', 'platform', 'portal', 'procurement', 'product', 'program', 'proxy',
  'read', 'reading', 'reporting', 'resource', 'royalty', 'royalties',
  'scheduler', 'demo', 'site', 'standardizer', 'state', 'store', 'stored', 'stores', 'streamer', 'suite', 'sweeps', 'sync',
  'teacher', 'tool', 'toolkit', 'topic', 'transportation',
  'value', 'warehouse', 'workflow', 'worlds',
]);

/**
 * Domain-specific synonyms for semantic matching
 * Key: canonical term, Value: array of synonyms
 */
const SYNONYMS: Record<string, string[]> = {
  // Performance related
  'performance': ['latency', 'speed', 'response', 'throughput', 'metrics'],
  'latency': ['performance', 'delay', 'response', 'time', 'speed'],
  'slow': ['latency', 'delay', 'performance', 'timeout'],

  // Error related
  'error': ['bug', 'issue', 'problem', 'failure', 'exception', 'fault'],
  'bug': ['error', 'issue', 'defect', 'problem', 'fault'],
  'issue': ['bug', 'error', 'problem', 'incident', 'ticket'],

  // Status related
  'status': ['state', 'health', 'condition', 'situation'],
  'critical': ['blocker', 'severe', 'urgent', 'high', 'major'],
  'blocker': ['critical', 'severe', 'urgent', 'showstopper'],

  // Metrics related
  'p95': ['percentile', 'p99', 'p50', 'latency'],
  'p99': ['percentile', 'p95', 'p50', 'latency'],
  'metric': ['metrics', 'measurement', 'data', 'stats', 'statistics'],

  // Action related
  'show': ['display', 'list', 'get', 'fetch', 'retrieve', 'find'],
  'get': ['show', 'fetch', 'retrieve', 'find', 'display'],
  'list': ['show', 'display', 'enumerate', 'get'],

  // Vulnerability related
  'vulnerability': ['vuln', 'security', 'cve', 'weakness', 'exposure'],
  'security': ['vulnerability', 'vuln', 'secure', 'protection'],
};

/**
 * Known project names and their variations
 * These get HIGH weight in similarity matching
 *
 * NOTE: This is a fallback set. The actual project names are loaded dynamically
 * from projectMapping.json via loadProjectNamesFromMapping()
 */
const DEFAULT_PROJECT_NAMES = new Set([
  'cmdm', 'cptk', 'sfdc', 'bfca', 'core', 'fairs', 'bookfairs',
  'demo', 'sonarqube', 'sonar', 'snyk', 'datadog', 'jira',
  'servicenow', 'qualys', 'opsgenie', 'statuspage', 'site247',
  'nwri', 'ewallet', 'fusion', 'kafka', 'kong', 'pmdm', 'teachables',
  'enterprise', 'aem-corp', 'reading clubs', 'payment portal', 'stored value'
]);

/**
 * Get project names set (uses cached mapping if available)
 */
function getProjectNames(): Set<string> {
  return getCachedProjectTerms();
}

/**
 * Intent words that indicate query type
 */
const INTENT_WORDS = new Set([
  // Query intents
  'show', 'get', 'list', 'find', 'display', 'fetch', 'retrieve',
  // Analysis intents
  'analyze', 'check', 'compare', 'review', 'assess', 'evaluate',
  // Status intents
  'status', 'health', 'state', 'condition',
  // Metric intents
  'performance', 'latency', 'metrics', 'statistics', 'count', 'total'
]);

// ============================================================================
// TEXT PROCESSING UTILITIES
// ============================================================================

/**
 * Normalize text for comparison
 * - Lowercase
 * - Strip punctuation (keep alphanumeric and spaces)
 * - Normalize whitespace
 */
function normalizeText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\w\s]/g, ' ')  // Replace punctuation with space
    .replace(/\s+/g, ' ')       // Normalize whitespace
    .trim();
}

/**
 * Basic stemming - strip common suffixes
 * This is a simple Porter-like stemmer for English
 */
function stem(word: string): string {
  if (word.length < 4) return word;

  // Common suffix patterns (order matters - longest first)
  const suffixes = [
    'ization', 'ational', 'fulness', 'iveness', 'ousness',
    'ation', 'ement', 'ness', 'ment', 'able', 'ible', 'ance', 'ence',
    'ing', 'ion', 'ity', 'ous', 'ive', 'ful', 'less', 'ism',
    'ly', 'ed', 'er', 'es', 's'
  ];

  for (const suffix of suffixes) {
    if (word.endsWith(suffix) && word.length - suffix.length >= 3) {
      return word.slice(0, -suffix.length);
    }
  }

  return word;
}

/**
 * Extract meaningful words from text
 * - Normalizes text
 * - Removes stop words
 * - Applies stemming
 * - Returns unique words
 */
function extractWords(text: string, options: {
  minLength?: number;
  applyStemming?: boolean;
  keepNumbers?: boolean;
} = {}): string[] {
  const { minLength = 2, applyStemming = true, keepNumbers = true } = options;

  const normalized = normalizeText(text);
  const words = normalized.split(/\s+/);

  const result: string[] = [];
  const seen = new Set<string>();

  for (const word of words) {
    // Skip if too short
    if (word.length < minLength) continue;

    // Skip stop words
    if (STOP_WORDS.has(word)) continue;

    // Skip pure numbers unless keepNumbers is true
    if (!keepNumbers && /^\d+$/.test(word)) continue;

    // Apply stemming
    const processed = applyStemming ? stem(word) : word;

    // Skip duplicates
    if (seen.has(processed)) continue;
    seen.add(processed);

    result.push(processed);
  }

  return result;
}

/**
 * Extract bigrams (2-word phrases) from text
 */
function extractBigrams(text: string): string[] {
  const words = extractWords(text, { applyStemming: false });
  const bigrams: string[] = [];

  for (let i = 0; i < words.length - 1; i++) {
    const word1 = words[i];
    const word2 = words[i + 1];
    if (word1 && word2) {
      bigrams.push(`${word1}_${word2}`);
    }
  }

  return bigrams;
}

// ============================================================================
// SIMILARITY FUNCTIONS
// ============================================================================

/**
 * Count shared words between two questions
 * Enhanced with stemming and synonym awareness
 *
 * @param question1 - First question
 * @param question2 - Second question
 * @returns Number of shared words/concepts
 */
export function countSharedWords(question1: string, question2: string): number {
  const words1 = extractWords(question1);
  const words2 = extractWords(question2);

  const set1 = new Set(words1);
  let sharedCount = 0;

  for (const word of words2) {
    // Direct match
    if (set1.has(word)) {
      sharedCount++;
      continue;
    }

    // Synonym match
    const synonyms = SYNONYMS[word];
    if (synonyms) {
      for (const syn of synonyms) {
        if (set1.has(syn) || set1.has(stem(syn))) {
          sharedCount++;
          break;
        }
      }
    }
  }

  return sharedCount;
}

/**
 * Count shared project names (high-weight matches)
 * Uses dynamic project names from projectMapping.json
 * Also considers synonyms (e.g., "chair person tool kit" matches "cptk")
 */
function countSharedProjects(question1: string, question2: string): number {
  const text1 = normalizeText(question1);
  const text2 = normalizeText(question2);
  const words1 = new Set(text1.split(/\s+/));
  const words2 = new Set(text2.split(/\s+/));

  const projectNames = getProjectNames();
  let projectMatches = 0;
  const matchedProjects = new Set<string>();

  // Check each project name and synonym
  for (const project of projectNames) {
    // Skip if already matched (avoid double counting via synonym)
    const canonical = normalizeProjectName(project);
    if (matchedProjects.has(canonical)) continue;

    // Check single-word project names
    if (words1.has(project) && words2.has(project)) {
      projectMatches++;
      matchedProjects.add(canonical);
      continue;
    }

    // Check multi-word project names (e.g., "chair person tool kit", "core services")
    if (project.includes(' ')) {
      const projectWords = project.split(/\s+/);
      const allWordsIn1 = projectWords.every(w => words1.has(w) || text1.includes(project));
      const allWordsIn2 = projectWords.every(w => words2.has(w) || text2.includes(project));

      if (allWordsIn1 && allWordsIn2) {
        projectMatches++;
        matchedProjects.add(canonical);
        continue;
      }
    }

    // Check if full project phrase appears in text
    if (text1.includes(project) && text2.includes(project)) {
      projectMatches++;
      matchedProjects.add(canonical);
    }
  }

  return projectMatches;
}

/**
 * Count shared intent words
 */
function countSharedIntents(question1: string, question2: string): number {
  const words1 = new Set(normalizeText(question1).split(/\s+/));
  const words2 = new Set(normalizeText(question2).split(/\s+/));

  let intentMatches = 0;

  for (const intent of INTENT_WORDS) {
    if (words1.has(intent) && words2.has(intent)) {
      intentMatches++;
    }
  }

  return intentMatches;
}

/**
 * Calculate Jaccard similarity between two questions
 * Enhanced with stemming
 *
 * @param question1 - First question
 * @param question2 - Second question
 * @returns Similarity score (0-1)
 */
export function calculateJaccardSimilarity(question1: string, question2: string): number {
  const words1 = new Set(extractWords(question1));
  const words2 = new Set(extractWords(question2));

  if (words1.size === 0 && words2.size === 0) return 1;
  if (words1.size === 0 || words2.size === 0) return 0;

  const intersection = new Set([...words1].filter(w => words2.has(w)));
  const union = new Set([...words1, ...words2]);

  return intersection.size / union.size;
}

/**
 * Calculate bigram similarity (phrase matching)
 */
function calculateBigramSimilarity(question1: string, question2: string): number {
  const bigrams1 = new Set(extractBigrams(question1));
  const bigrams2 = new Set(extractBigrams(question2));

  if (bigrams1.size === 0 && bigrams2.size === 0) return 0;
  if (bigrams1.size === 0 || bigrams2.size === 0) return 0;

  const intersection = [...bigrams1].filter(b => bigrams2.has(b)).length;
  const union = new Set([...bigrams1, ...bigrams2]).size;

  return intersection / union;
}

/**
 * Calculate Levenshtein distance between two strings
 * Used for fuzzy matching of typos
 */
function levenshteinDistance(str1: string, str2: string): number {
  const m = str1.length;
  const n = str2.length;

  // Early exit for empty strings
  if (m === 0) return n;
  if (n === 0) return m;

  // Create distance matrix with proper initialization
  const dp: number[][] = [];
  for (let i = 0; i <= m; i++) {
    dp[i] = new Array<number>(n + 1).fill(0);
  }

  // Initialize first column
  for (let i = 0; i <= m; i++) {
    dp[i]![0] = i;
  }

  // Initialize first row
  for (let j = 0; j <= n; j++) {
    dp[0]![j] = j;
  }

  // Fill the matrix
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const char1 = str1.charAt(i - 1);
      const char2 = str2.charAt(j - 1);
      const cost = char1 === char2 ? 0 : 1;
      dp[i]![j] = Math.min(
        dp[i - 1]![j]! + 1,      // deletion
        dp[i]![j - 1]! + 1,      // insertion
        dp[i - 1]![j - 1]! + cost // substitution
      );
    }
  }

  return dp[m]![n]!;
}

/**
 * Check if two words are similar (allowing for typos)
 * Uses Levenshtein distance with threshold based on word length
 */
function areSimilarWords(word1: string, word2: string): boolean {
  if (word1 === word2) return true;

  const maxLen = Math.max(word1.length, word2.length);
  if (maxLen < 4) return word1 === word2;  // No fuzzy matching for short words

  const distance = levenshteinDistance(word1, word2);
  const threshold = maxLen <= 5 ? 1 : 2;  // Allow 1-2 char difference

  return distance <= threshold;
}

/**
 * Count fuzzy word matches (handles typos)
 */
function countFuzzyMatches(question1: string, question2: string): number {
  const words1 = extractWords(question1, { applyStemming: false });
  const words2 = extractWords(question2, { applyStemming: false });

  let fuzzyMatches = 0;
  const matched = new Set<number>();

  for (const word1 of words1) {
    for (let i = 0; i < words2.length; i++) {
      if (matched.has(i)) continue;

      const word2 = words2[i];
      if (word2 && areSimilarWords(word1, word2)) {
        fuzzyMatches++;
        matched.add(i);
        break;
      }
    }
  }

  return fuzzyMatches;
}

// ============================================================================
// MAIN SIMILARITY DETECTION
// ============================================================================

/**
 * Calculate combined similarity score using multiple metrics
 * Returns a score from 0 to 1
 */
export function calculateCombinedSimilarity(question1: string, question2: string): {
  score: number;
  breakdown: {
    jaccardScore: number;
    bigramScore: number;
    projectMatches: number;
    intentMatches: number;
    sharedWords: number;
    fuzzyMatches: number;
  };
} {
  const jaccardScore = calculateJaccardSimilarity(question1, question2);
  const bigramScore = calculateBigramSimilarity(question1, question2);
  const projectMatches = countSharedProjects(question1, question2);
  const intentMatches = countSharedIntents(question1, question2);
  const sharedWords = countSharedWords(question1, question2);
  const fuzzyMatches = countFuzzyMatches(question1, question2);

  // Weighted combination
  // Project matches are HIGH weight (domain-specific queries)
  // Intent matches indicate same type of question
  const weights = {
    jaccard: 0.25,
    bigram: 0.15,
    project: 0.30,  // High weight for project name matches
    intent: 0.15,
    words: 0.10,
    fuzzy: 0.05
  };

  // Normalize scores to 0-1 range
  const normalizedProject = Math.min(projectMatches / 2, 1);  // Cap at 2 projects
  const normalizedIntent = Math.min(intentMatches / 3, 1);    // Cap at 3 intents
  const normalizedWords = Math.min(sharedWords / 5, 1);       // Cap at 5 words
  const normalizedFuzzy = Math.min(fuzzyMatches / 5, 1);      // Cap at 5 fuzzy

  const score =
    (weights.jaccard * jaccardScore) +
    (weights.bigram * bigramScore) +
    (weights.project * normalizedProject) +
    (weights.intent * normalizedIntent) +
    (weights.words * normalizedWords) +
    (weights.fuzzy * normalizedFuzzy);

  return {
    score: Math.min(score, 1),  // Cap at 1
    breakdown: {
      jaccardScore,
      bigramScore,
      projectMatches,
      intentMatches,
      sharedWords,
      fuzzyMatches
    }
  };
}

/**
 * Detect if two questions are semantically similar
 * Uses multiple heuristics combined for robust matching
 *
 * @param question1 - First question
 * @param question2 - Second question
 * @param threshold - Similarity threshold (default: 0.35 for combined score)
 * @returns true if questions are likely similar
 */
export async function detectSimilarQuestion(
  question1: string,
  question2: string,
  threshold: number = 0.35
): Promise<boolean> {
  try {
    const { score, breakdown } = calculateCombinedSimilarity(question1, question2);

    // Log for debugging
    console.log(`[SemanticSimilarity] Score: ${score.toFixed(3)} (threshold: ${threshold})`);
    console.log(`[SemanticSimilarity] Breakdown:`, {
      jaccard: breakdown.jaccardScore.toFixed(3),
      bigram: breakdown.bigramScore.toFixed(3),
      projects: breakdown.projectMatches,
      intents: breakdown.intentMatches,
      words: breakdown.sharedWords,
      fuzzy: breakdown.fuzzyMatches
    });

    // Primary check: combined score above threshold
    if (score >= threshold) {
      console.log(`[SemanticSimilarity] ✅ Questions are similar (score: ${score.toFixed(3)})`);
      return true;
    }

    // Secondary check: Same project + same intent = similar
    if (breakdown.projectMatches >= 1 && breakdown.intentMatches >= 1) {
      console.log(`[SemanticSimilarity] ✅ Similar (same project + intent)`);
      return true;
    }

    // Tertiary check: High word overlap (3+ shared meaningful words)
    if (breakdown.sharedWords >= 3) {
      console.log(`[SemanticSimilarity] ✅ Similar (${breakdown.sharedWords} shared words)`);
      return true;
    }

    console.log(`[SemanticSimilarity] ❌ Not similar enough`);
    return false;

  } catch (error) {
    console.warn('[SemanticSimilarity] Error:', error);
    // Fail-open: assume not similar on error
    return false;
  }
}

/**
 * Quick similarity check using only word count
 * Faster than full similarity calculation
 * Use as pre-filter before expensive operations
 *
 * @param question1 - First question
 * @param question2 - Second question
 * @param minSharedWords - Minimum shared words required (default: 2)
 * @returns true if questions share enough words
 */
export function quickSimilarityCheck(
  question1: string,
  question2: string,
  minSharedWords: number = 2
): boolean {
  // Fast check: same project name
  const projectMatches = countSharedProjects(question1, question2);
  if (projectMatches >= 1) return true;

  // Word overlap check
  const sharedWords = countSharedWords(question1, question2);
  return sharedWords >= minSharedWords;
}

// ============================================================================
// INITIALIZATION & EXPORTS
// ============================================================================

/**
 * Initialize semantic similarity module
 * Preloads project mapping from projectMapping.json
 * Call this at application startup for optimal performance
 */
export async function initializeSemanticSimilarity(): Promise<void> {
  try {
    await loadProjectNamesFromMapping();
    console.log('[SemanticSimilarity] Initialized with project mapping');
  } catch (error) {
    console.warn('[SemanticSimilarity] Failed to load project mapping, using defaults:', error);
  }
}

/**
 * Get all project terms (canonical names + synonyms) from projectMapping.json
 * Ensures the cache is loaded first. Used by preClassifier.ts (Option B: single source of truth)
 *
 * @returns Set of all project terms (lowercased)
 */
export async function getAllProjectTerms(): Promise<Set<string>> {
  const cache = await loadProjectNamesFromMapping();
  return cache.allTerms;
}

/**
 * Get canonical project name from user input
 * Useful for clustering and analytics
 */
export function getCanonicalProjectName(name: string): string {
  return normalizeProjectName(name);
}

/**
 * Check if a term is a known project name or synonym
 */
export function isProjectName(term: string): boolean {
  const projectNames = getProjectNames();
  return projectNames.has(term.toLowerCase());
}

/**
 * Extract project names from a question
 * Returns array of canonical project names found in the text
 */
export function extractProjectNamesFromText(text: string): string[] {
  const normalizedText = normalizeText(text);
  const words = normalizedText.split(/\s+/);
  const projectNames = getProjectNames();
  const singleWordMatches = new Set<string>();  // raw single-word hits
  const multiWordMatches: string[] = [];        // raw multi-word hits

  for (const word of words) {
    if (projectNames.has(word)) {
      singleWordMatches.add(word);
    }
  }

  // Also check multi-word project names
  for (const project of projectNames) {
    if (project.includes(' ') && normalizedText.includes(project)) {
      multiWordMatches.push(project);
    }
  }

  // Remove single-word matches that are part of a matched multi-word project name
  // e.g., if "bookfairs ca" matched, remove standalone "bookfairs" to prevent
  // it from fuzzy-resolving to a different project like "bookfairs us"
  for (const multiWord of multiWordMatches) {
    const parts = multiWord.split(/\s+/);
    for (const part of parts) {
      singleWordMatches.delete(part);
    }
  }

  const found = new Set<string>();
  for (const word of singleWordMatches) {
    found.add(normalizeProjectName(word));
  }
  for (const project of multiWordMatches) {
    found.add(normalizeProjectName(project));
  }

  return Array.from(found);
}

/**
 * Extract metadata (projects + time period) from question text
 * Uses helpers.ts for project extraction (cached, fuzzy matched)
 * Uses regex for time period extraction (fast, no LLM)
 *
 * Performance: 10-50ms total (vs 300-800ms LLM)
 *
 * @param question - User question text
 * @param projectMappingPath - Path to projectMapping.json (optional, uses auto-detection)
 * @returns Metadata object with projects array and time period string
 *
 * @example
 * await extractMetadataFromQuestion("Show CMDM bugs from last 7 days", "src/data/projectMapping.json")
 * // => { projects: ["schl cmdm"], time_period: "7" }
 *
 * @example
 * await extractMetadataFromQuestion("What is eWallet performance recently?", "src/data/projectMapping.json")
 * // => { projects: ["sfdc"], time_period: "7" }
 */
export async function extractMetadataFromQuestion(
  question: string,
  projectMappingPath?: string
): Promise<{ projects: string[]; time_period: string }> {
  // 1. Extract project names using existing logic (lines 805-825)
  const projectsFromText = extractProjectNamesFromText(question);

  // 2. Find working path with multi-path fallback
  const possiblePaths = [
    projectMappingPath,                               // Explicit path (if provided)
    process.env.PROJECT_NAME_MAPPING_PATH,            // Docker path (/usr/src/data/...)
    "src/data/projectMapping.json",                   // Local dev path (from repo root)
    "./src/data/projectMapping.json",                 // Relative path
    path.join(process.cwd(), "src/data/projectMapping.json"),  // Absolute path
  ].filter(Boolean) as string[];

  let workingPath: string | null = null;
  for (const p of possiblePaths) {
    try {
      await fs.promises.access(p, fs.constants.R_OK);
      workingPath = p;
      break;
    } catch {
      // Try next path
    }
  }

  if (!workingPath) {
    console.warn('[extractMetadataFromQuestion] Project mapping file not found at any path, returning empty projects');
    // Fallback: return extracted projects without fuzzy matching
    return {
      projects: projectsFromText,  // Use raw extracted names (no fuzzy match)
      time_period: extractTimePeriodFromText(question),
    };
  }

  // 3. Fuzzy match against projectMapping.json (use helpers.ts cached logic)
  const { checkForProjectNameMapping } = await import("../helpers");
  const fuzzyProjects = new Set<string>();

  for (const project of projectsFromText) {
    const canonical = await checkForProjectNameMapping(project, workingPath);
    if (canonical) {
      fuzzyProjects.add(canonical);
    }
  }

  // 3b. Fallback: if no projects found via exact synonym matching, try individual
  // words through fuzzy matching (handles partial synonym matches like "ewallet"
  // matching "ewallet2 services"). Skip stop words, intent words, and common
  // English words to prevent false positives (e.g., "customer" → "customer mdm").
  if (fuzzyProjects.size === 0) {
    const words = normalizeText(question).split(/\s+/).filter(
      w => w.length >= 3 && !STOP_WORDS.has(w) && !INTENT_WORDS.has(w) && !COMMON_ENGLISH_WORDS.has(w)
    );
    for (const word of words) {
      const canonical = await checkForProjectNameMapping(word, workingPath);
      if (canonical) {
        fuzzyProjects.add(canonical);
      }
    }
  }

  // 4. Extract time period using existing regex logic (lines 842-872)
  const time_period = extractTimePeriodFromText(question);

  return {
    projects: Array.from(fuzzyProjects),
    time_period,
  };
}

/**
 * Extract time period from text using regex patterns (NO LLM)
 * Returns numeric days or "NA"
 *
 * Examples:
 * - "last 7 days" → "7"
 * - "last week" → "7"
 * - "last month" → "30"
 * - "last quarter" → "90"
 * - "recently" → "7"
 * - "no time mention" → "NA"
 *
 * @param text - Question text to analyze
 * @returns String representation of days or "NA"
 */
export function extractTimePeriodFromText(text: string): string {
  const lowerText = text.toLowerCase();

  // Direct patterns: "last N days/weeks/months/years"
  const patterns: Array<[RegExp, (match: RegExpMatchArray) => number]> = [
    [/last\s+(\d+)\s+days?/i, (m) => parseInt(m[1]!)],
    [/last\s+(\d+)\s+weeks?/i, (m) => parseInt(m[1]!) * 7],
    [/last\s+(\d+)\s+months?/i, (m) => parseInt(m[1]!) * 30],
    [/last\s+(\d+)\s+years?/i, (m) => parseInt(m[1]!) * 365],
    [/past\s+(\d+)\s+days?/i, (m) => parseInt(m[1]!)],
    [/past\s+(\d+)\s+weeks?/i, (m) => parseInt(m[1]!) * 7],
    [/past\s+(\d+)\s+months?/i, (m) => parseInt(m[1]!) * 30],

    // Named periods
    [/last\s+week|past\s+week|this\s+week/i, () => 7],
    [/last\s+month|past\s+month|this\s+month/i, () => 30],
    [/last\s+quarter|past\s+quarter|this\s+quarter/i, () => 90],
    [/last\s+year|past\s+year|this\s+year/i, () => 365],
    [/today|last\s+24\s+hours/i, () => 1],
    [/recently/i, () => 7],
  ];

  for (const [pattern, converter] of patterns) {
    const match = lowerText.match(pattern);
    if (match) {
      return converter(match).toString();
    }
  }

  return "NA";
}

// ============================================================================
// EXPORTS FOR TESTING
// ============================================================================

export const _testing = {
  normalizeText,
  stem,
  extractWords,
  extractBigrams,
  levenshteinDistance,
  areSimilarWords,
  countFuzzyMatches,
  countSharedProjects,
  countSharedIntents,
  STOP_WORDS,
  SYNONYMS,
  DEFAULT_PROJECT_NAMES,
  INTENT_WORDS,
  loadProjectNamesFromMapping,
  getProjectNames,
  normalizeProjectName,
};
