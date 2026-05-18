/**
 * Pre-Classification Utility for Conversation History Optimization
 *
 * PURPOSE: Fast, heuristic-based classification to determine if conversation history
 * should be loaded from database. This avoids unnecessary DB calls for
 * greetings and clearly new questions.
 *
 * FEATURES:
 * - Comprehensive project name detection (from projectMapping.json synonyms)
 * - N-gram and phrase matching
 * - Domain-specific term identification (tools, services, teams)
 * - Fuzzy matching support using fast-fuzzy library
 * - Priority-based classification
 *
 * CRITICAL: Priority order matters! Followup indicators MUST be checked
 * BEFORE project names to ensure "What about cmdm?" loads history.
 *
 * @see `/home/abhik/.claude/plans/iterative-frolicking-feigenbaum.md` for design details
 */

import { Searcher } from "fast-fuzzy";
import { extractMetadataFromQuestion, initializeSemanticSimilarity, getAllProjectTerms } from "./semantic-similarity";
import { hasIntentKeyword, detectMetricCategory, matchesSqlAgent } from "./intentKeywords";

export enum ClassificationHint {
  LIKELY_GREETING = "likely_greeting",
  LIKELY_CAPABILITY = "likely_capability",  // NEW: "What projects?", "What can you do?"
  LIKELY_DASHBOARD = "likely_dashboard",    // NEW: "vulnerability dashboard", "sprint dashboard"
  LIKELY_NEW_QUESTION = "likely_new",
  LIKELY_FOLLOWUP = "likely_followup",
  UNKNOWN = "unknown"
}

/**
 * Structured result from pre-classification including extracted project names
 *
 * This enriched return type enables:
 * - Single extraction point for project names (no re-extraction downstream)
 * - Multi-project detection to override LIKELY_FOLLOWUP classification
 * - Project data reuse in cache logic and workflow execution
 * - Pre-computed metricCategory and isSqlAgent (eliminates redundant calls)
 *
 * OPTIMIZATION (2026-01-20): Added metricCategory, isSqlAgent, hasIntent
 * to enable centralized classification - computed ONCE, passed through pipeline
 */
export interface ClassificationResult {
  hint: ClassificationHint;
  projects: string[];
  isMultiProject: boolean;
  projectCount: number;
  /** Detected metric category: 'performance' | 'functional' | 'operational' | etc. */
  metricCategory: string | null;
  /** Whether query matches SQL Agent patterns (Datadog/Snyk) */
  isSqlAgent: boolean;
  /** Whether query contains any intent keyword */
  hasIntent: boolean;
  /** Detected dashboard type when hint is LIKELY_DASHBOARD */
  detectedDashboardType: string | null;
}

// =============================================================================
// PROJECT NAMES - Dynamically loaded from projectMapping.json (Option B)
// =============================================================================
// DESIGN: Uses getAllProjectTerms() from semantic-similarity.ts as single source of truth.
// The hardcoded DEFAULT_PROJECT_NAMES is ONLY a fallback if projectMapping.json fails to load.
// On first call to getClassificationHint(), initializeSemanticSimilarity() loads the cache.
// =============================================================================

// Fallback default - only used if projectMapping.json fails to load
const DEFAULT_PROJECT_NAMES: string[] = [
  "cptk", "cmdm", "sfdc", "bookfairs", "ewallet", "nwri", "kafka", "kong",
  "core services", "enterprise", "teachables", "qualys", "wiz", "fusion",
  "payment portal", "aem corp", "aem-corp", "fatpipe", "iam services",
  "mydemo", "demo", "state program", "data engineering",
  "erp services", "amazon mq", "message bridge", "is common services",
  "aso", "rco us", "rco ca", "classroom magazines", "stored value",
  "bookfairs us", "bookfairs ca", "amazon sftp", "mqseries", "pmdm",
];

// Dynamic cache - populated from projectMapping.json via semantic-similarity.ts
let _projectNamesCache: string[] | null = null;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Searcher<T,U> generic is complex; internal cache only
let _projectSearcherCache: any = null;

/**
 * Get the current project names array (dynamic or fallback)
 * Uses the cache populated by loadDynamicProjectNames()
 */
function getProjectNamesArray(): string[] {
  return _projectNamesCache ?? DEFAULT_PROJECT_NAMES;
}

/**
 * Get the fuzzy searcher (lazily created after dynamic names are loaded)
 */
function getProjectSearcher() {
  if (!_projectSearcherCache) {
    _projectSearcherCache = new Searcher(getProjectNamesArray(), {
      caseSensitive: false,
      returnMatchData: true,
      threshold: 0.85,
    });
  }
  return _projectSearcherCache;
}

/**
 * Load project names dynamically from projectMapping.json via semantic-similarity.ts
 * Called once during getClassificationHint() after initializeSemanticSimilarity()
 */
async function loadDynamicProjectNames(): Promise<void> {
  if (_projectNamesCache !== null) return; // Already loaded

  try {
    const allTerms = await getAllProjectTerms();
    _projectNamesCache = Array.from(allTerms);
    // Rebuild the searcher with dynamic names
    _projectSearcherCache = new Searcher(_projectNamesCache, {
      caseSensitive: false,
      returnMatchData: true,
      threshold: 0.85,
    });
    console.log(`[PreClassifier] Loaded ${_projectNamesCache.length} project names/synonyms from projectMapping.json`);
  } catch (error) {
    console.warn('[PreClassifier] Failed to load dynamic project names, using defaults:', error);
    _projectNamesCache = DEFAULT_PROJECT_NAMES;
    _projectSearcherCache = new Searcher(DEFAULT_PROJECT_NAMES, {
      caseSensitive: false,
      returnMatchData: true,
      threshold: 0.85,
    });
  }
}

// Common typos and variations for robust matching
const COMMON_TYPO_CORRECTIONS: Record<string, string> = {
  // CMDM variations
  "cmdn": "cmdm",
  "cdmm": "cmdm",
  "cmmd": "cmdm",
  "cmdmm": "cmdm",
  // CPTK variations
  "cptki": "cptk",
  "cpkt": "cptk",
  "cptlk": "cptk",
  "cptook": "cptoolkit",
  // SFDC variations
  "sdfc": "sfdc",
  "sfcd": "sfdc",
  // Bookfairs variations
  "bokfairs": "bookfairs",
  "bookfiar": "bookfairs",
  "bookfars": "bookfairs",
  // ewallet variations
  "ewalet": "ewallet",
  "ewallt": "ewallet",
  // qualys variations
  "qualyis": "qualys",
  "qualis": "qualys",
  // sonarqube variations
  "sonarcube": "sonarqube",
  "sonerqube": "sonarqube",
};

// =============================================================================
// DOMAIN-SPECIFIC TERMS (tools, services, metrics)
// =============================================================================

// Tool/Service names - indicate a domain-specific question (likely needs tools)
const TOOL_NAMES: string[] = [
  "jira", "snyk", "sonarqube", "sonar", "servicenow", "snow",
  "datadog", "qualys", "wiz", "opsgenie", "site24x7", "statuspage",
  "github", "gitlab", "splunk", "grafana", "prometheus"
];

// Team names - context indicator
const TEAM_NAMES: string[] = [
  "platform engineering", "web engineering", "ecommerce", "e-commerce",
  "customer engineering", "data engineering", "erp team",
  "infrastructure", "devops", "sre", "techops"
];

// =============================================================================
// PATTERN DEFINITIONS (ordered by priority)
// =============================================================================

// Priority 1: Greetings - definitely don't need history
const GREETING_PATTERNS: RegExp[] = [
  /^hi\b/i,
  /^hello\b/i,
  /^hey\b/i,
  /^thanks?\b/i,
  /^thank\s+you\b/i,
  /^bye\b/i,
  /^goodbye\b/i,
  /^good\s+(morning|afternoon|evening|night)\b/i,
  /^howdy\b/i,
  /^greetings\b/i,
  /^what'?s?\s+up\b/i,
  /^yo\b/i,
  /^see\s+you\b/i,
];

// Priority 2: Followup indicators - MUST load history
// CRITICAL: Check these BEFORE project names!
// P0 FIX (2026-01-28): Narrowed patterns to reduce false positives
// - "this/that/these/those" now requires followup context words
// - "more/detail" now requires "on/about" or explicit followup
const FOLLOWUP_INDICATORS: RegExp[] = [
  // Pronouns referring to previous context (NARROWED to reduce false positives)
  // OLD: /\b(this|that|these|those)\b/i - matched "Show bugs in this project CMDM"
  // NEW: Only match when followed by context-reference words
  /\b(this|that|these|those)\s+(one|result|data|answer|response|chart|table|info|metric|card|report)\b/i,
  /^(this|that)\s+(is|was|has|shows)\b/i,       // "this is interesting" - sentence start only
  /^it\b/i,                                      // "It has many bugs"
  /\bit\s+(has|is|was|shows|seems)\b/i,         // "it has/is/was..."

  // Requests for expansion/clarification (NARROWED to reduce false positives)
  // OLD: /\b(more|detail|explain|elaborate|expand)\b/i - matched "more bugs for CMDM"
  // NEW: Require explicit followup context
  /\b(more|explain|elaborate|expand)\s+(on|about)\s*(this|that|it)?\b/i,
  /\bmore\s+(details?|info|information)\b/i,    // "more details", "more info"
  /\btell\s+me\s+more\b/i,                      // "tell me more" (moved here)
  /\bshow\s+me\s+more\b/i,                      // "show me more" (moved here)
  /\b(summarize|summary|recap|overview)\s+(this|that|the\s+above)?\b/i,
  /\b(clarify|clarification)\b/i,

  // Temporal/contextual references
  /\b(previous|above|earlier|before|mentioned)\b/i,
  /\b(same|similar)\s+(project|app|application)\b/i,
  /\b(the\s+)?same\s+for\b/i,                       // "the same for CMDM", "same for X"
  /^also\s+(show|get|fetch|list)\b/i,              // "also show ewallet"

  // Question patterns that reference context
  /^what\s+about\b/i,                           // "What about X?"
  /^how\s+about\b/i,                            // "How about X?"
  /^and\s+(what|how|why)\b/i,                   // "And what about..."
  /^also\b/i,                                   // "Also, show me..."

  // Continuation patterns
  /^can\s+you\s+(also|further|additionally)\b/i,
  // NOTE: "tell me more" and "show me more" moved to expansion section above
  /\bagain\b/i,                                 // "Show me again"
  /\btoo\b$/i,                                  // "...X too"

  // Temporal reference patterns (explicit past references)
  /\b(like|just\s+like)\s+(last\s+time|before|previously|earlier)\b/i,  // "like last time", "just like before"
  /\bsame\s+as\s+(before|last\s+time|earlier|previously)\b/i,           // "same as before", "same as last time"
  /\b(repeat|redo)\b/i,                                                  // "repeat that", "redo the analysis"

  // Analytical follow-up patterns (card mode specific)
  /^(analyze|analyse)\s+(this|that|the)\b/i,
  /^what\s+do\s+you\s+(think|recommend)\b/i,
  /^any\s+(insights?|recommendations?|suggestions?)\b/i,
  /\btrend\b.*\b(this|that|the)\b/i,
  /^compare\s+(this|that|these|those)\b/i,
  /^why\s+(is|are|was|were)\s+(this|that|it)\b/i,

  // ═══════════════════════════════════════════════════════════════════════════
  // NEW: Comparison and project switch patterns
  // Fixes "compare with cmdm" issue - these MUST trigger history loading
  // ═══════════════════════════════════════════════════════════════════════════
  /^compare\s+(with|to)\s+\w+/i,             // "compare with cmdm", "compare to sfdc"
  /\bvs\.?\s+\w+/i,                          // "vs cmdm", "sfdc vs cmdm", "vs."
  /\bversus\s+\w+/i,                         // "versus cmdm"
  /^how\s+does\s+\w+\s+compare\b/i,          // "how does cmdm compare?"
  /^and\s+\w+\s*\??$/i,                      // "and cmdm?", "and sfdc"
  /^now\s+(for|show|get|check|with)\s+/i,   // "now for cmdm", "now show sfdc"
  /^for\s+\w+\s*\??$/i,                      // "for cmdm?", "for sfdc"
  /^with\s+\w+\s*\??$/i,                     // "with cmdm?"
  /^(another|other|different)\s+(project|app|application|one)/i, // "another project"
];

// Priority 3: New question indicators (action verbs with targets)
const NEW_QUESTION_PATTERNS: RegExp[] = [
  /^show\s+(me\s+)?(all\s+)?/i,                 // "Show me all bugs..."
  /^what\s+(is|are)\s+the\b/i,                  // "What are the bugs..."
  /^list\s+(all\s+)?/i,                         // "List all bugs..."
  /^get\s+(me\s+)?/i,                           // "Get me the data..."
  /^give\s+(me\s+)?/i,                          // "Give me details..."
  /^fetch\s+/i,                                 // "Fetch the data..."
  /^find\s+/i,                                  // "Find bugs in..."
  /^display\s+/i,                               // "Display performance..."
  /^retrieve\s+/i,                              // "Retrieve metrics..."
  /^pull\s+/i,                                  // "Pull the report..."
  /^check\s+/i,                                 // "Check the status..."
  /^query\s+/i,                                 // "Query the database..."
  /^how\s+(is|are)\s+\w+\s+(performing|doing)\b/i, // "How is CMDM performing?"
];

// Priority 4: Performance/metrics keywords (triggers Datadog tools)
const PERFORMANCE_KEYWORDS = /\b(performance|performing|latency|runtime|p50|p75|p90|p95|p99|percentile|fastest|slowest|best|worst|top\s*\d*|bottom\s*\d*|apm|rum|load\s*time|response\s*time|throughput|error\s*rate)\b/i;

// Priority 5: Security/vulnerability keywords (triggers Qualys/Snyk tools)
const SECURITY_KEYWORDS = /\b(vulnerability|vulnerabilities|vuln|cve|security|exploit|patch|critical\s*(vuln|issue|bug)?|high\s*(vuln|severity)|medium\s*(vuln|severity)|low\s*(vuln|severity))\b/i;

// Priority 6: Infrastructure keywords (triggers Qualys)
const INFRASTRUCTURE_KEYWORDS = /\b(windows|linux|oracle|aws|azure|gcp|cloud|server|hosted|on-?prem|ashburn|syntax|invia|jcvcenter|ec2|s3|lambda|eks|ecs|rds)\b/i;

// Priority 7: Bug/defect keywords (triggers Jira)
const BUG_KEYWORDS = /\b(bug|bugs|defect|defects|issue|issues|ticket|tickets|blocker|critical|major|minor|open|resolved|sprint|backlog)\b/i;

// Priority 8: Code quality keywords (triggers SonarQube)
const CODE_QUALITY_KEYWORDS = /\b(code\s*(smell|quality|coverage)|sonar|technical\s*debt|maintainability|reliability|hotspot|security\s*hotspot|duplication)\b/i;

// Priority 9: Operations/Incidents keywords (triggers ServiceNow/Statuspage)
const OPERATIONS_KEYWORDS = /\b(incident|incidents|outage|outages|change\s*request|change\s*requests|uptime|downtime|status|operational|ops)\b/i;

// Priority 3: DNS Security keywords (triggers Cisco Umbrella tools)
// MUST be checked BEFORE SECURITY_KEYWORDS to prevent "dns security" matching generic "security"
const UMBRELLA_KEYWORDS = /\b(umbrella|cisco\s*umbrella|dns\s*(security|protection|posture|summary|activity|investigation|blocked|block\s*list)|swg|secure\s*web\s*gateway|web\s*gateway|roaming\s*computer|dns\s*agent|blocked\s*domain|domain\s*investigation|whois|dga|threat\s*categor|malicious\s*domain|blocklist)\b/i;

// Priority 4: Endpoint Security keywords (triggers SentinelOne tools)
// Matches S1-specific terms + generic agent/endpoint compliance/infection queries
const SENTINELONE_KEYWORDS = /\b(sentinelone|sentinel\s*one|sentinel\s*1|s1\s*agent|edr|endpoint\s*detection|endpoint\s*response|endpoint\s*protection|agent\s*version\s*(compliance|outdated|status)|infected\s*(endpoint|workstation|machine|agent)|endpoint\s*security\s*posture|non.?compliant\s*(endpoint|workstation)|endpoint\s*compliance|workstation\s*compliance)\b/i;

// Priority 5: Identity Security keywords (triggers Silverfort tools)
// Matches Silverfort-specific terms + service account protection/MFA queries
const SILVERFORT_KEYWORDS = /\b(silverfort|silver\s*fort|service\s*account\s*(protection|security|posture|compliance|risk)|identity\s*(security|posture|protection)|mfa\s*(policy|coverage|protection|compliance)|kerberoasting|as.?rep\s*roasting|brute\s*force\s*attack|lateral\s*movement|privileged\s*access|highly\s*privileged|dormant\s*(account|service)|service\s*account\s*dashboard)\b/i;

// =============================================================================
// N-GRAM EXTRACTION (for fuzzy matching)
// =============================================================================

function extractNgrams(text: string, n: number = 2): string[] {
  // P1 FIX (2026-01-28): Strip punctuation before splitting to improve fuzzy matching
  // OLD: "cmdm?" → n-gram: ["cmdm?"] → fuzzy search failed on punctuation
  // NEW: "cmdm?" → n-gram: ["cmdm"] → fuzzy search succeeds
  const cleanText = text.replace(/[^\w\s]/g, '').toLowerCase();
  const words = cleanText.split(/\s+/).filter(w => w.length > 0);
  if (words.length < n) return [words.join(' ')];

  const ngrams: string[] = [];
  for (let i = 0; i <= words.length - n; i++) {
    ngrams.push(words.slice(i, i + n).join(' '));
  }
  return ngrams;
}

// =============================================================================
// FUZZY PROJECT NAME MATCHING
// =============================================================================

/**
 * Apply typo corrections to text
 */
function applyTypoCorrections(text: string): string {
  const words = text.toLowerCase().split(/\s+/);
  const corrected = words.map(word => COMMON_TYPO_CORRECTIONS[word] || word);
  return corrected.join(' ');
}

/**
 * Calculate Levenshtein distance between two strings
 */
function levenshteinDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const dp: number[][] = Array(m + 1).fill(null).map(() => Array(n + 1).fill(0) as number[]);

  for (let i = 0; i <= m; i++) dp[i]![0] = i;
  for (let j = 0; j <= n; j++) dp[0]![j] = j;

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      if (a[i - 1] === b[j - 1]) {
        dp[i]![j] = dp[i - 1]![j - 1]!;
      } else {
        dp[i]![j] = 1 + Math.min(dp[i - 1]![j]!, dp[i]![j - 1]!, dp[i - 1]![j - 1]!);
      }
    }
  }

  return dp[m]![n]!;
}

/**
 * Check if word is similar to any project name (allowing 1-2 char typos)
 */
function isSimilarToProject(word: string, maxDistance: number = 2): boolean {
  const lowerWord = word.toLowerCase();

  // Skip very short words (< 3 chars) - too many false positives
  if (lowerWord.length < 3) return false;

  for (const project of getProjectNamesArray()) {
    // Only compare words of similar length (within 2 chars difference)
    if (Math.abs(lowerWord.length - project.length) > maxDistance) continue;

    const distance = levenshteinDistance(lowerWord, project.toLowerCase());
    if (distance <= maxDistance) {
      return true;
    }
  }

  return false;
}

function hasProjectNameFuzzy(text: string): boolean {
  const normalizedText = text.toLowerCase();
  const projectNames = getProjectNamesArray();
  const searcher = getProjectSearcher();

  // 1. Word boundary check first (fast path)
  // P1 FIX (2026-01-28): Use word boundary matching instead of includes() to prevent false positives
  // OLD: "scmdm" matched "cmdm" via substring → FALSE POSITIVE
  // NEW: "scmdm" does NOT match "cmdm" (no word boundary) → CORRECT
  for (const project of projectNames) {
    // Escape regex special chars in project name, then wrap with word boundaries
    const escapedProject = project.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(`\\b${escapedProject}\\b`, 'i');
    if (regex.test(normalizedText)) {
      return true;
    }
  }

  // 2. Apply typo corrections and check again (also with word boundaries)
  const correctedText = applyTypoCorrections(normalizedText);
  if (correctedText !== normalizedText) {
    for (const project of projectNames) {
      const escapedProject = project.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(`\\b${escapedProject}\\b`, 'i');
      if (regex.test(correctedText)) {
        return true;
      }
    }
  }

  // 3. Word-level Levenshtein distance check for typos
  const words = normalizedText.split(/\s+/).filter(w => w.length >= 3);
  for (const word of words) {
    // Allow 1 char typo for short words (3-5 chars), 2 for longer
    const maxDistance = word.length <= 5 ? 1 : 2;
    if (isSimilarToProject(word, maxDistance)) {
      return true;
    }
  }

  // 4. Extract bigrams and trigrams for fuzzy matching
  const bigrams = extractNgrams(normalizedText, 2);
  const trigrams = extractNgrams(normalizedText, 3);
  const candidates = [...bigrams, ...trigrams];

  for (const candidate of candidates) {
    const results = searcher.search(candidate);
    if (results.length > 0 && results[0] && results[0].score > 0.75) {
      return true;
    }
  }

  // 5. Full text fuzzy search as last resort
  const fullResults = searcher.search(normalizedText);
  if (fullResults.length > 0 && fullResults[0] && fullResults[0].score > 0.75) {
    return true;
  }

  return false;
}

// =============================================================================
// TOOL/DOMAIN TERM DETECTION
// =============================================================================

function hasDomainTerm(text: string): boolean {
  const normalizedText = text.toLowerCase();

  // Check tool names
  for (const tool of TOOL_NAMES) {
    if (normalizedText.includes(tool)) {
      return true;
    }
  }

  // Check team names
  for (const team of TEAM_NAMES) {
    if (normalizedText.includes(team)) {
      return true;
    }
  }

  return false;
}

// =============================================================================
// MAIN CLASSIFICATION FUNCTION
// =============================================================================

/**
 * Fast pre-classification of user questions to determine if history loading is needed.
 * Returns structured result with extracted project names for pipeline reuse.
 *
 * PERFORMANCE: 10-50ms (fuzzy project extraction via extractMetadataFromQuestion)
 *
 * @param question - The user's question text
 * @returns Promise<ClassificationResult> with hint, projects, and metadata
 *
 * Classification Rules (User-Defined):
 * 1. GREETING_PATTERNS → LIKELY_GREETING (skip history)
 * 2. Multiple projects (2+) → LIKELY_NEW_QUESTION (standalone comparison, cacheable)
 * 3. Single project + clear intent/tool → LIKELY_NEW_QUESTION (specific query, cacheable)
 * 4. No project name → LIKELY_FOLLOWUP (needs context)
 * 5. Single project but vague/no tool → LIKELY_FOLLOWUP (contextual reference)
 * 6. DOMAIN_KEYWORDS alone → LIKELY_NEW_QUESTION (skip history)
 * 7. DEFAULT → LIKELY_FOLLOWUP (safe: load history, skip cache)
 */
export async function getClassificationHint(question: string): Promise<ClassificationResult> {
  // Handle null/undefined/empty
  if (!question || typeof question !== 'string' || question.trim().length === 0) {
    return {
      hint: ClassificationHint.UNKNOWN,
      projects: [],
      isMultiProject: false,
      projectCount: 0,
      metricCategory: null,
      isSqlAgent: false,
      hasIntent: false,
    };
  }

  const trimmed = question.trim().toLowerCase();

  // ═══════════════════════════════════════════════════════════════════════════
  // Step 0: Initialize project mapping cache (loads projectMapping.json if needed)
  // This ensures extractMetadataFromQuestion() has access to all project synonyms
  // Cache persists across requests, so subsequent calls are instant (0ms)
  // Also loads dynamic PROJECT_NAMES for hasProjectNameFuzzy() (Phase 4: Option B)
  // ═══════════════════════════════════════════════════════════════════════════
  await initializeSemanticSimilarity();
  await loadDynamicProjectNames();

  // ═══════════════════════════════════════════════════════════════════════════
  // Step 1: Extract project names ONCE at the start (single extraction point)
  // Uses fuzzy matching against projectMapping.json (10-50ms, cached)
  // ═══════════════════════════════════════════════════════════════════════════
  const metadata = await extractMetadataFromQuestion(question);
  const projects = metadata.projects;
  const projectCount = projects.length;
  const isMultiProject = projectCount >= 2;

  // ═══════════════════════════════════════════════════════════════════════════
  // Step 2: Detect intent/tool keywords from user question
  // Uses shared config from intentKeywords.ts (single source of truth)
  // OPTIMIZATION: Compute ALL values ONCE here, pass through pipeline
  // ═══════════════════════════════════════════════════════════════════════════
  const hasIntent = hasIntentKeyword(trimmed);
  const metricCategory = detectMetricCategory(trimmed);
  const isSqlAgent = matchesSqlAgent(trimmed);

  // Helper to build consistent result object (DRY)
  const buildResult = (hint: ClassificationHint, dashboardType: string | null = null): ClassificationResult => ({
    hint,
    projects,
    isMultiProject,
    projectCount,
    metricCategory,
    isSqlAgent,
    hasIntent,
    detectedDashboardType: dashboardType,
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Step 3: Apply classification rules (highest priority first)
  // ═══════════════════════════════════════════════════════════════════════════

  // -------------------------------------------------------------------------
  // Rule 1: GREETING_PATTERNS (highest priority, skip everything else)
  // -------------------------------------------------------------------------
  for (const pattern of GREETING_PATTERNS) {
    if (pattern.test(trimmed)) {
      return buildResult(ClassificationHint.LIKELY_GREETING);
    }
  }

  // -------------------------------------------------------------------------
  // Rule 1b: CAPABILITY_PATTERNS - "What projects?", "What can you do?"
  // NEW: Returns static response listing all 37 projects and 9 services (ZERO LLM)
  // Performance: <1ms vs 3-5s LLM call = 100% cost savings
  // -------------------------------------------------------------------------
  if (isCapabilityQuery(trimmed)) {
    return buildResult(ClassificationHint.LIKELY_CAPABILITY);
  }

  // -------------------------------------------------------------------------
  // Rule 1c: DASHBOARD keyword + no valid project
  // "vulnerability dashboard" (0 projects) → bypass
  // "CMDM dashboard" (1 project) → let workflow handle it
  // Right-side cards API already handles dashboard views — return static response.
  // -------------------------------------------------------------------------
  const dashboardResult = detectDashboardKeyword(trimmed);
  if (dashboardResult.isDashboard && projectCount === 0) {
    return buildResult(ClassificationHint.LIKELY_DASHBOARD, dashboardResult.dashboardType);
  }

  // -------------------------------------------------------------------------
  // Rule 2: Multiple projects (2+) → LIKELY_NEW_QUESTION (standalone comparison, cacheable)
  // Example: "payment portal vs rco ca in term of latency" → 2 projects → NEW
  // -------------------------------------------------------------------------
  if (isMultiProject) {
    return buildResult(ClassificationHint.LIKELY_NEW_QUESTION);
  }

  // -------------------------------------------------------------------------
  // Rule 2b: EXPLICIT COMPARISON PATTERNS → LIKELY_FOLLOWUP (needs history for context)
  // P0 FIX (2026-01-28): Check comparison patterns BEFORE single-project+intent check
  // These patterns STRONGLY imply context reference, even with project name + intent
  // Example: "What about CMDM performance?" → should INHERIT from previous question
  // -------------------------------------------------------------------------
  const EXPLICIT_COMPARISON_PATTERNS: RegExp[] = [
    /^what\s+about\b/i,         // "What about CMDM?"
    /^how\s+about\b/i,          // "How about SFDC?"
    /^compare\s+(with|to)\b/i,  // "Compare with CMDM"
    /\bvs\.?\s+\w+/i,           // "vs cmdm", "SFDC vs CMDM"
    /^and\s+\w+\s*\??$/i,       // "and cmdm?"
    /^now\s+(for|show|get)\b/i, // "now for cmdm"
    /^for\s+\w+\s*\??$/i,       // "for cmdm?"
  ];

  for (const pattern of EXPLICIT_COMPARISON_PATTERNS) {
    if (pattern.test(trimmed)) {
      return buildResult(ClassificationHint.LIKELY_FOLLOWUP);
    }
  }

  // -------------------------------------------------------------------------
  // Rule 3: Single project + clear intent/tool → LIKELY_NEW_QUESTION (specific query, cacheable)
  // Example: "What is CMDM performance?" → 1 project + "performance" keyword → NEW
  // NOTE: This check comes AFTER explicit comparison patterns to handle context-dependent queries
  // -------------------------------------------------------------------------
  if (projectCount === 1 && hasIntent) {
    return buildResult(ClassificationHint.LIKELY_NEW_QUESTION);
  }

  // -------------------------------------------------------------------------
  // Rule 4: No project name (even with keywords) → LIKELY_FOLLOWUP (needs context)
  // Example: "what about performance?" → 0 projects + "performance" keyword → FOLLOWUP
  // User emphasized: "what about performance is still likely followup as we dont have project name"
  // -------------------------------------------------------------------------
  if (projectCount === 0) {
    // Check FOLLOWUP_INDICATORS for explicit followup patterns
    for (const pattern of FOLLOWUP_INDICATORS) {
      if (pattern.test(trimmed)) {
        return buildResult(ClassificationHint.LIKELY_FOLLOWUP);
      }
    }

    // Org-wide categories don't need a project name — treat as new question.
    // jira_data / servicenow_data are added here so "show open incidents" or
    // "list jira projects" (no app name) are treated as new questions, not
    // followups, and route directly to the local Postgres clients.
    const ORG_WIDE_CATEGORIES = [
      "umbrella", "vulnerability", "infrastructure", "sentinelone", "silverfort", "silverfort_data",
      "jira_data", "servicenow_data", "dynatrace", "datadog", "itam_data", "jira_tickets",
    ];
    if (metricCategory && ORG_WIDE_CATEGORIES.includes(metricCategory) && hasIntent) {
      return buildResult(ClassificationHint.LIKELY_NEW_QUESTION);
    }

    // Even without explicit followup patterns, no project = followup
    return buildResult(ClassificationHint.LIKELY_FOLLOWUP);
  }

  // -------------------------------------------------------------------------
  // Rule 5: Single project but vague/no intent → LIKELY_FOLLOWUP (contextual reference)
  // Example: "what about CMDM?" → 1 project + no intent → FOLLOWUP
  // -------------------------------------------------------------------------
  if (projectCount === 1 && !hasIntent) {
    return buildResult(ClassificationHint.LIKELY_FOLLOWUP);
  }

  // -------------------------------------------------------------------------
  // DEFAULT → LIKELY_FOLLOWUP (safe: load history, skip cache)
  // No patterns matched = vague question likely referencing context
  //
  // NOTE: All projectCount branches are exhaustively handled above:
  //   projectCount >= 2 → LIKELY_NEW_QUESTION (Rule 1)
  //   projectCount === 1 && hasIntent → LIKELY_NEW_QUESTION (Rule 3)
  //   projectCount === 0 → LIKELY_FOLLOWUP (Rule 4)
  //   projectCount === 1 && !hasIntent → LIKELY_FOLLOWUP (Rule 5)
  // This default is a safety fallback that should rarely be reached.
  // -------------------------------------------------------------------------
  return buildResult(ClassificationHint.LIKELY_FOLLOWUP);
}

// =============================================================================
// CAPABILITY PATTERNS - Detect "What projects?", "What can you do?" queries
// =============================================================================
// These patterns trigger static capability responses (ZERO LLM cost)
// Examples: "What projects do you support?", "List all applications", "What can you help with?"

const CAPABILITY_PATTERNS: RegExp[] = [
  // Project-focused queries
  /\b(what|which|list|show|tell)\s*(me\s*)?(all\s*)?(the\s*)?(projects?|applications?|apps?)\b/i,
  /\bprojects?\s*(do\s*)?you\s*(support|have|monitor|track|cover)\b/i,
  /\b(supported|available|monitored)\s*(projects?|applications?|apps?)\b/i,
  /\blist\s*(of\s*)?(all\s*)?(projects?|applications?|apps?)\b/i,

  // Service/capability-focused queries
  /\bwhat\s*(can|do)\s*you\s*(do|help|assist|provide|offer)\b/i,
  /\b(your|the)\s*(capabilities?|features?|functions?)\b/i,
  /\bwhat\s*(kind\s*of\s*)?(data|info|information|metrics?)\s*(do\s*you|can\s*you)\b/i,
  /\bwhat\s*(services?|tools?)\s*(are\s*)?(available|supported)\b/i,
  /\bhow\s*can\s*you\s*help\b/i,
  /\bwhat\s*do\s*you\s*(know|have\s*access\s*to)\b/i,

  // Explicit capability questions
  /\b(tell|show)\s*me\s*(about\s*)?(your\s*)?(capabilities?|what\s*you\s*can\s*do)\b/i,

  // P1 FIX (2026-01-28): Typo-tolerant capability patterns
  // Common typos: "u" for "you", "wat/wut" for "what", "ur" for "your"
  /\bwhat\s*(projects?|apps?)\s*(do\s*)?(u|you)\s*(have|support|got)\b/i,  // "what projects do u have?"
  /\b(wat|wut)\s*(can|do)\s*(u|you)\s*(do|help)\b/i,                       // "wat can u do?"
  /\bshow\s*(me\s*)?(ur|your)\s*(projects?|capabilities?)\b/i,             // "show me ur projects"
  /\b(wat|wut)\s*(projects?|apps?)\b/i,                                    // "wat projects?"
  /\bprojects\s*(u|you)\s*(have|got|support)\b/i,                          // "projects u have?"
];

/**
 * Check if query is asking about capabilities/projects (for fast-path)
 */
function isCapabilityQuery(text: string): boolean {
  const lower = text.toLowerCase().trim();
  for (const pattern of CAPABILITY_PATTERNS) {
    if (pattern.test(lower)) {
      return true;
    }
  }
  return false;
}

// =============================================================================
// DETERMINISTIC GREETING RESPONSES (Zero LLM)
// =============================================================================

const GREETING_RESPONSES = {
  hello: `Hello! I'm your enterprise monitoring assistant. I can help you with:

• **Performance** - Datadog APM/RUM metrics, latency, P95/P99 analysis
• **Defects** - Jira bugs, issues, sprint tracking
• **Security** - Snyk vulnerabilities, Qualys infrastructure findings
• **Code Quality** - SonarQube analysis, technical debt, code smells
• **Operations** - ServiceNow incidents, Statuspage status, Site24x7 monitoring

What would you like to know about your applications?`,

  // P1 FIX (2026-01-28): Add time-of-day greeting response
  greeting_time: `Good day! I'm your enterprise monitoring assistant. I can help you with:

• **Performance** - Datadog APM/RUM metrics, latency, P95/P99 analysis
• **Defects** - Jira bugs, issues, sprint tracking
• **Security** - Snyk vulnerabilities, Qualys infrastructure findings
• **Code Quality** - SonarQube analysis, technical debt, code smells
• **Operations** - ServiceNow incidents, Statuspage status, Site24x7 monitoring

What would you like to know about your applications?`,

  thanks: "You're welcome! Let me know if you need anything else about your applications.",

  bye: "Goodbye! Feel free to return anytime you need help with your applications.",

  help: `I can help you with questions about your applications. Try asking:

• "Show me bugs in CMDM"
• "What is the performance of CPTK?"
• "List critical vulnerabilities in SFDC"
• "Compare performance of ewallet and payment portal"
• "Top 5 slowest applications"

What would you like to know?`,
} as const;

// =============================================================================
// DASHBOARD KEYWORD DETECTION
// =============================================================================
// Condition: "dashboard" keyword present AND no valid project extracted.
// If a project IS present (e.g., "CMDM dashboard"), let the workflow handle it.
//
// Why this is needed (observed bugs):
//   "vulnerability dashboard" → bypass misclassifies as teamcomparison (blocked)
//   "code quality dashboard" → bypass fails no_project_detected → tool errors
// Both cases waste 4-8s and return no useful answer.

/** Typed dashboard patterns: "<category> dashboard" → specific dashboard type */
const DASHBOARD_KEYWORD_MAP: Array<{ type: string; pattern: RegExp }> = [
  { type: "teamcomparison",       pattern: /\b(sprint|team)\s*dashboard\b/i },
  { type: "qualitycomparison",    pattern: /\b(code\s*)?quality\s*dashboard\b/i },
  { type: "qualitycomparison",    pattern: /\bsonar(qube)?\s*dashboard\b/i },
  { type: "functionalcomparison", pattern: /\b(functional|defect|bug)\s*dashboard\b/i },
  { type: "functionalcomparison", pattern: /\bjira\s*dashboard\b/i },
  { type: "performancecomparison",pattern: /\b(performance|latency)\s*dashboard\b/i },
  { type: "performancecomparison",pattern: /\bdatadog\s*dashboard\b/i },
  { type: "vulnerability",        pattern: /\b(vulnerabilit(y|ies)|security)\s*dashboard\b/i },
  { type: "vulnerability",        pattern: /\bqualys\s*dashboard\b/i },
  { type: "umbrella",             pattern: /\b(umbrella|dns(\s*security)?)\s*dashboard\b/i },
  { type: "sentinelone",          pattern: /\b(sentinelone|sentinel\s*one|s1|edr|endpoint(\s*security)?)\s*dashboard\b/i },
  { type: "silverfort",           pattern: /\b(silverfort|silver\s*fort|identity(\s*security)?|service\s*account(\s*protection)?)\s*dashboard\b/i },
];

/** Anti-patterns: questions ABOUT dashboards, not requests FOR dashboards */
const DASHBOARD_INQUIRY_RE = /\b(what('?s| is| are)|how\s+(does|do|can|to)|explain|describe|why\s+(is|does)|tell\s+me\s+about)\b.*\bdashboard\b/i;
const DASHBOARD_COMPLAINT_RE = /\bdashboard\s+(not\s+)?(working|loading|broken|empty|showing|display)/i;

function detectDashboardKeyword(text: string): { isDashboard: boolean; dashboardType: string | null } {
  const lower = text.toLowerCase().trim();

  // Anti-patterns first — questions about dashboards are NOT requests
  if (DASHBOARD_INQUIRY_RE.test(lower) || DASHBOARD_COMPLAINT_RE.test(lower)) {
    return { isDashboard: false, dashboardType: null };
  }

  // Must contain "dashboard" keyword
  if (!/\bdashboard\b/i.test(lower)) {
    return { isDashboard: false, dashboardType: null };
  }

  // Has "dashboard" — check for typed pattern to determine dashboard type
  for (const { type, pattern } of DASHBOARD_KEYWORD_MAP) {
    if (pattern.test(lower)) {
      return { isDashboard: true, dashboardType: type };
    }
  }

  // Generic "dashboard" (bare word, "show me the dashboard", etc.)
  return { isDashboard: true, dashboardType: "generic" };
}

// =============================================================================
// DETERMINISTIC DASHBOARD RESPONSES (Zero LLM)
// =============================================================================

const DASHBOARD_TYPE_LABELS: Record<string, string> = {
  teamcomparison: "Sprint / Team Comparison",
  qualitycomparison: "Code Quality",
  functionalcomparison: "Functional / Defects",
  performancecomparison: "Performance",
  vulnerability: "Vulnerability",
  umbrella: "Umbrella (DNS Security)",
  sentinelone: "SentinelOne (Endpoint Security)",
  silverfort: "Silverfort (Identity Security)",
  generic: "Dashboard",
};

export function getDashboardResponse(dashboardType: string | null): string {
  const label = DASHBOARD_TYPE_LABELS[dashboardType || "generic"] || "Dashboard";
  return `📊 Your **${label}** dashboard visualization is loading on the right panel. It contains detailed metrics, charts, and data tables for your request. Please refer to the dashboard cards on the right for comprehensive insights.\n\nIf you have a specific question about the data (e.g., "What are the critical vulnerabilities in CMDM?"), feel free to ask and I'll provide a detailed analysis.`;
}

/**
 * Get deterministic greeting response (zero LLM calls)
 *
 * @param input - User's greeting input
 * @returns Appropriate greeting response
 */
export function getGreetingResponse(input: string): string {
  const lower = input.toLowerCase().trim();

  // P1 FIX (2026-01-28): Add time-of-day greeting patterns
  // "Good morning", "Good afternoon", "Good evening", "Good day"
  if (/^good\s+(morning|afternoon|evening|day|night)\b/i.test(lower)) {
    return GREETING_RESPONSES.greeting_time;
  }
  if (/^(hi|hello|hey|greetings|howdy)\b/.test(lower)) {
    return GREETING_RESPONSES.hello;
  }
  if (/^(thanks?|thank\s*you)\b/.test(lower)) {
    return GREETING_RESPONSES.thanks;
  }
  if (/^(bye|goodbye|see\s*you|later|cheers|take\s*care)\b/.test(lower)) {
    return GREETING_RESPONSES.bye;
  }
  if (/^(help|what\s*can\s*you\s*do|how\s*do\s*i)\b/.test(lower)) {
    return GREETING_RESPONSES.help;
  }

  // Fallback
  return GREETING_RESPONSES.hello;
}

// =============================================================================
// DETERMINISTIC CAPABILITY RESPONSES (Zero LLM)
// =============================================================================
// Returns static response for "What projects?", "What can you do?" queries
// Uses full project list (37 apps) and service list (9 services) from persona.ts
// Performance: <1ms (vs 3-5s LLM call) - 100% cost savings

/**
 * Get deterministic capability response (zero LLM calls)
 *
 * Returns a comprehensive response listing all 37 supported projects
 * organized by category, plus all 9 integrated monitoring services.
 *
 * @param input - User's capability question
 * @returns Formatted capability response or null if not a capability query
 */
export function getCapabilityResponse(input: string): string | null {
  const lower = input.toLowerCase().trim();

  // Check if this is a capability query
  if (!isCapabilityQuery(lower)) {
    return null;
  }

  // Determine response type based on SPECIFIC keywords
  // Only narrow focus if query EXPLICITLY mentions projects OR services
  const isExplicitlyProjectFocused = /\b(projects?|applications?|apps?)\b/i.test(lower) &&
    !/\b(services?|capabilities?)\b/i.test(lower);  // Not also asking about services
  const isExplicitlyServiceFocused = /\b(services?|capabilities?)\b/i.test(lower) &&
    !/\b(projects?|applications?|apps?)\b/i.test(lower);  // Not also asking about projects

  // Build response - DEFAULT to BOTH unless explicitly focused on one
  const parts: string[] = [];

  // Always start with intro
  parts.push(CAPABILITY_RESPONSES.intro);

  // Include projects unless explicitly asking only about services
  if (!isExplicitlyServiceFocused) {
    parts.push(CAPABILITY_RESPONSES.projects);
  }

  // Include services unless explicitly asking only about projects
  if (!isExplicitlyProjectFocused) {
    parts.push(CAPABILITY_RESPONSES.services);
  }

  parts.push(CAPABILITY_RESPONSES.footer);

  return parts.join("\n\n");
}

/**
 * Static capability responses - precomputed at module load
 * Contains full project list (37 apps) organized by category and 9 services
 */
const CAPABILITY_RESPONSES = {
  intro: `# Demo Application Insights Assistant

I'm your **enterprise monitoring assistant** specialized in application performance, security posture, and operational health for Demo's technology portfolio.

I help DevOps, SRE, and engineering teams get instant insights about **37 Demo applications** through **9 integrated monitoring services**.`,

  projects: `## Supported Projects (37 Demo Applications)

I can query monitoring and quality data for the following applications:

### Customer & Data
- **CMDM** (Customer Master Data Management)
- **SFDC** (Salesforce CRM)
- **PMDM** (Product Master Data)
- **Data Engineering / SDC**
- **Data Lake Engineering**

### E-Commerce
- **Payment Portal / eWallet**
- **Reading Clubs US** (RCO US)
- **Reading Clubs CA** (RCO CA)
- **Classroom Magazines**
- **MyDemo Portal**
- **Stored Value / eGift**
- **ASO / TSO / TCB** (Demo Stores)
- **FatPipe POS**

### Book Fairs
- **Bookfairs US**
- **Bookfairs CA**
- **CPTK** (Chairperson Toolkit)

### Integration Services
- **Kafka** Message Streaming
- **Amazon MQ**
- **Message Bridge**
- **IS Common Services**
- **Kong** API Gateway
- **MQSeries / MessageBroker / ICS**
- **Amazon SFTP**

### Enterprise Systems
- **Core Services**
- **Enterprise Platform** (AEM)
- **ERP Services** (Fusion)
- **OTC EBS Services**
- **OTM Services**
- **IAM Services**
- **Oracle Fusion Cloud**
- **eCMS**
- **WMI** (Warehouse Management)

### Education & Content
- **Teachables**
- **NWRI** (New Worlds Reading)
- **State Program** (LA-READS)
- **AEM Corporate**

### Other
- **Royalties Management**`,

  services: `## Integrated Monitoring Services (9 Data Sources)

I have access to the following monitoring and quality services:

| Service | What I Can Query |
|---------|------------------|
| **Datadog** | P95 latency, page load times, error rates, request throughput |
| **Jira** | Bug counts by severity, defect status, sprint defects |
| **SonarQube** | Code bugs, code smells, vulnerabilities, quality ratings (A-E), coverage |
| **Snyk** | CVE/CWE vulnerabilities, severity breakdown, fixable issues |
| **ServiceNow** | Incidents, change requests, emergency changes, CMDB metadata |
| **Statuspage** | Outage history, incident details, scheduled maintenance |
| **Site24x7** | Uptime percentage, response times, availability |
| **Opsgenie** | Alert response time, resolution metrics, SLA performance |
| **Qualys/WIZ** | Server vulnerabilities, severity breakdown, age analysis |`,

  footer: `---

**Try asking:**
- "What is the P95 latency for CMDM?"
- "Show critical bugs in CPTK"
- "Compare security vulnerabilities in Payment Portal vs SFDC"
- "How many outages did Bookfairs have last month?"`,
};

// =============================================================================
// HELPER FUNCTIONS FOR LOGGING AND DEBUGGING
// =============================================================================

/**
 * Get human-readable description of classification hint
 */
export function getHintDescription(hint: ClassificationHint): string {
  switch (hint) {
    case ClassificationHint.LIKELY_GREETING:
      return "Greeting detected - skip history, check cache";
    case ClassificationHint.LIKELY_CAPABILITY:
      return "Capability query - return static response (zero LLM)";
    case ClassificationHint.LIKELY_NEW_QUESTION:
      return "New question detected - skip history, check cache";
    case ClassificationHint.LIKELY_FOLLOWUP:
      return "Followup/vague question - load history, skip cache";
    case ClassificationHint.UNKNOWN:
      return "Ambiguous question - load history (safe default)";
  }
}

/**
 * Debug function to understand why a question was classified a certain way
 */
export async function debugClassification(question: string): Promise<{
  hint: ClassificationHint;
  reason: string;
  projectMatch: boolean;
  domainMatch: boolean;
}> {
  const classificationResult = await getClassificationHint(question);
  const hint = classificationResult.hint;
  const projectMatch = hasProjectNameFuzzy(question);
  const domainMatch = hasDomainTerm(question);

  let reason = "Default (unknown)";

  // Determine reason based on pattern matching
  for (const pattern of GREETING_PATTERNS) {
    if (pattern.test(question)) {
      reason = "Greeting pattern match";
      break;
    }
  }

  for (const pattern of FOLLOWUP_INDICATORS) {
    if (pattern.test(question)) {
      reason = "Followup indicator match";
      break;
    }
  }

  if (projectMatch && reason === "Default (unknown)") {
    reason = "Project name detected";
  }

  if (PERFORMANCE_KEYWORDS.test(question) && reason === "Default (unknown)") {
    reason = "Performance keyword";
  }

  if (SECURITY_KEYWORDS.test(question) && reason === "Default (unknown)") {
    reason = "Security keyword";
  }

  if (BUG_KEYWORDS.test(question) && reason === "Default (unknown)") {
    reason = "Bug/defect keyword";
  }

  if (domainMatch && reason === "Default (unknown)") {
    reason = "Domain term detected";
  }

  return { hint, reason, projectMatch, domainMatch };
}

// =============================================================================
// EXPORTS FOR TESTING
// =============================================================================

export const _testing = {
  get PROJECT_NAMES() { return getProjectNamesArray(); },
  DEFAULT_PROJECT_NAMES,
  getProjectNamesArray,
  loadDynamicProjectNames,
  TOOL_NAMES,
  TEAM_NAMES,
  GREETING_PATTERNS,
  FOLLOWUP_INDICATORS,
  NEW_QUESTION_PATTERNS,
  COMMON_TYPO_CORRECTIONS,
  hasProjectNameFuzzy,
  hasDomainTerm,
  extractNgrams,
  applyTypoCorrections,
  levenshteinDistance,
  isSimilarToProject,
};
