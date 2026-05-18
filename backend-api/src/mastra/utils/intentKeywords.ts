/**
 * Shared Intent Keywords Configuration
 *
 * Single source of truth for intent/metric category detection across:
 * - preClassifier.ts (fast regex matching)
 * - steps.ts (SQL Agent detection)
 * - intentExtraction.ts (LLM prompt context)
 *
 * Based on METRIC CATEGORIES table from intentExtraction.ts lines 88-97
 *
 * Three-Layer Matching (2026-01-20):
 * - Layer 1: Fast regex (existing patterns) - <0.1ms
 * - Layer 2: Stem-based matching (handles plurals) - 0.3-0.5ms
 * - Layer 3: Typo correction (dictionary + Levenshtein) - <2ms
 */

import { _testing as semanticTesting } from './semantic-similarity';
const { stem, levenshteinDistance } = semanticTesting;

// ============================================================================
// CANONICAL BASE WORDS (for stem matching and Levenshtein fallback)
// ============================================================================

/**
 * Base words per category - used for stemming and typo detection
 * These are the canonical forms that get stemmed for Layer 2 matching
 */
export const INTENT_BASE_WORDS: Record<string, string[]> = {
  performance: [
    'performance', 'latency', 'load', 'response', 'runtime', 'slow', 'fast',
    'speed', 'apm', 'rum', 'datadog', 'percentile', 'throughput', 'timeout',
    // Datadog metric types present in preClassifier.ts but missing here
    'rps', 'error rate',
    // Plurals (Porter Stemmer may not handle all correctly)
    'latencies', 'responses', 'runtimes', 'timeouts'
  ],
  functional: [
    'bug', 'defect', 'issue', 'ticket', 'blocker', 'jira',
    'production', 'functional', 'quality',
    'critical',  // Common severity keyword for bugs/defects
    'priority', 'assignee', 'sprint', 'epic', 'story', 'task',
    // Priority levels, severity, resolution tracking
    'showstopper', 'resolution', 'unresolved',
    // Plurals
    'bugs', 'defects', 'issues', 'tickets', 'blockers',
    'showstoppers', 'resolutions'
  ],
  quality: [
    'code', 'smell', 'maintainability', 'debt', 'sonar', 'sonarqube',
    'coverage', 'reliability', 'duplication', 'hotspot', 'technical',
    // SonarQube concepts
    'ncloc',
    // Plurals
    'smells', 'hotspots', 'duplications'
  ],
  operational: [
    'uptime', 'availability', 'incident', 'outage', 'monitoring', 'alert',
    'sla', 'servicenow', 'statuspage', 'site24x7', 'opsgenie', 'change',
    'dynatrace', 'logs', 'metrics', 'cpu', 'memory', 'infrastructure',
    'datadog', 'apm', 'observability', 'trace', 'tracing',
    'silverfort', 'authentication', 'auth', 'login', 'mfa', 'risk',
    'itam', 'asset', 'assets', 'laptop', 'switch', 'configuration', 'ci',
    // Plurals (critical: "incidents" was not matching before)
    'incidents', 'outages', 'alerts', 'changes', 'laptops', 'switches'
  ],
  vulnerability: [
    'vulnerability', 'server', 'platform', 'linux', 'windows', 'qualys',
    'wiz', 'cve', 'infrastructure', 'security', 'patch', 'exploit',
    // Plurals (critical: "vulnerabilities" was not matching before)
    'vulnerabilities', 'servers', 'platforms', 'patches', 'exploits', 'cves',
    // Abbreviated forms, device types, infra-specific terms
    'vuln', 'vulns',
    'network', 'gear', 'firewall', 'switch', 'router',
    'severity', 'remediation', 'patching',
    'aging', 'aged', 'onprem', 'hosted',
    // Qualys scanner names ('was' omitted — too common as English word)
    'vmdr',
  ],
  infrastructure: [
    'asset', 'footprint', 'supportability', 'inventory', 'cmdb',
    'end-of-life', 'eol', 'distribution',
    // Note: 'hosting' removed — its stem "host" collides with vulnerability's "hosted",
    // causing Qualys/WIZ vulnerability queries to be misclassified as infrastructure.
    // "hosting distribution/breakdown" is still matched by infrastructure regex patterns (line 355).
    // Plurals
    'assets', 'inventories'
  ],
  snyk: [
    'snyk', 'dependency', 'package', 'npm', 'maven', 'nuget', 'pip',
    'lodash', 'outdated',
    // Snyk-specific concepts
    // NOTE: "vulnerable" and "patchable" removed — their stems ("vulner", "patch")
    // collide with vulnerability category's "vulnerability" and "patch", causing
    // "OS patches for Windows" to misclassify as snyk. Both terms are already
    // covered by snyk regex patterns ("vulnerable package", "patchable vulnerabilit").
    'fixable',
    // Plurals
    'dependencies', 'packages'
  ],
  sprintdata: [
    'sprint', 'velocity', 'burndown', 'agile', 'story', 'point',
    'commitment', 'backlog', 'iteration',
    // Plurals
    'sprints', 'stories', 'points', 'commitments', 'backlogs', 'iterations'
  ],
  umbrella: [
    'umbrella', 'dns', 'domain', 'cisco', 'whois', 'threat',
    'phishing', 'malware', 'botnet', 'blocked', 'swg',
    'dga', 'blocklist', 'roaming', 'investigate',
    // Plurals
    'domains', 'threats', 'blocklists',
    // Tool-specific terms (security summary)
    // NOTE: 'posture' removed — it's generic (quality posture, functional posture, security posture of X).
    // Umbrella-specific posture queries are caught by Layer 1 regexes (e.g. /\b(dns\s*posture)\b/i).
    'gateway', 'encrypted', 'transparent',
    // Tool-specific terms (deployment)
    'enrollment', 'deployment',
    // Tool-specific terms (top threats)
    'malicious', 'uncategorized', 'benign',
    // Tool-specific terms (domain investigation)
    'reputation', 'categorization',
  ],
  sentinelone: [
    'sentinelone', 'sentinel', 'edr', 'endpoint detection',
    'endpoint response', 'endpoint protection',
    // Agent-specific terms
    's1 agent', 'agent version', 'agent health', 'agent compliance',
    // Infection/threat terms (S1-specific, not generic vulnerability)
    'infected', 'compromised',
    // Compliance terms
    'non-compliant', 'noncompliant',
    // Plurals
    'agents',
  ],
  silverfort: [
    'silverfort', 'silver fort',
    // Service account terms
    'service account protection', 'service account security',
    'service account posture', 'service account risk',
    'service account compliance',
    // Identity security terms
    'identity security', 'identity posture', 'identity protection',
    // MFA/policy terms
    'mfa policy', 'mfa coverage', 'mfa protection',
    // Incident types (Silverfort-specific)
    'kerberoasting', 'brute force', 'lateral movement',
    'as-rep roasting', 'asrep roasting',
    // Account classification
    'privileged access', 'highly privileged', 'dormant account',
    'dormant service', 'interactive login',
    // Plurals
    'service accounts',
  ],
  teamcomparison: [
    'compare', 'comparison', 'vs', 'versus', 'ranking', 'leaderboard',
    'benchmark', 'top teams', 'best teams', 'dashboard',
    // Plurals
    'comparisons', 'rankings', 'benchmarks'
  ],
  jira_data: [
    'jira issue', 'jira ticket', 'jira project', 'jira team', 'jira user',
    'jira comment', 'jira member', 'issue list', 'open issues',
    // Plurals
    'jira issues', 'jira tickets', 'jira projects', 'jira users', 'jira comments',
  ],
  servicenow_data: [
    'incident', 'incidents', 'change request', 'change requests',
    'cmdb item', 'cmdb items', 'cmdb summary', 'cmdb health',
    'configuration item', 'servicenow user', 'snow user',
    'incident list', 'open incident', 'p1 incident', 'p2 incident',
    // Plurals / variants
    'rfc', 'change ticket', 'change order', 'snow staff',
  ],
};

// ============================================================================
// TYPO CORRECTION DICTIONARY (Layer 3a - instant lookup)
// ============================================================================

/**
 * Common typos → correct word mapping
 * Used for instant typo correction before Levenshtein (much faster)
 */
const INTENT_TYPO_CORRECTIONS: Record<string, string> = {
  // Performance typos
  'performnace': 'performance', 'performace': 'performance', 'preformance': 'performance',
  'perfomance': 'performance', 'perforamce': 'performance',
  'latnecy': 'latency', 'latecy': 'latency', 'latncy': 'latency', 'latecny': 'latency',
  'respone': 'response', 'resposne': 'response',
  // Operational typos
  'incidnet': 'incident', 'incdent': 'incident', 'inicdent': 'incident',
  'incedent': 'incident', 'incidnt': 'incident', 'incidient': 'incident',
  'outag': 'outage', 'ouatge': 'outage',
  'availabilty': 'availability', 'availablity': 'availability', 'avaialability': 'availability',
  'upitme': 'uptime', 'uptme': 'uptime',
  // Vulnerability typos
  'vulnerabilty': 'vulnerability', 'vulerability': 'vulnerability', 'vulernability': 'vulnerability',
  'vulnerabiliy': 'vulnerability', 'vunlerability': 'vulnerability',
  // Plural forms (Levenshtein matches singular but plural needs explicit entry for stem path)
  'vulnerebilities': 'vulnerabilities', 'vulnerebility': 'vulnerability',
  'vulnerabilites': 'vulnerabilities', 'vulnerabilties': 'vulnerabilities',
  // High edit-distance variants (>2 edits, Levenshtein won't catch)
  'vunerability': 'vulnerability', 'vlnerability': 'vulnerability',
  'vunerabilities': 'vulnerabilities', 'vlnerabilities': 'vulnerabilities',
  // Short-form typos (<7 chars, below MIN_LENGTH_FOR_LEVENSHTEIN)
  'critcal': 'critical', 'critial': 'critical', 'crtical': 'critical',
  'severty': 'severity', 'severiy': 'severity',
  'explot': 'exploit', 'expolit': 'exploit',
  'ptach': 'patch', 'pacth': 'patch',
  'qulays': 'qualys', 'quayls': 'qualys',
  // Dependency typos
  'dependecy': 'dependency', 'dependncy': 'dependency', 'dependancy': 'dependency',
  'pacakge': 'package', 'packge': 'package', 'pakage': 'package',
  // Functional typos
  'defct': 'defect', 'defekt': 'defect', 'deffect': 'defect',
  'isssue': 'issue', 'isseu': 'issue', 'isue': 'issue',
  'tickt': 'ticket', 'tiket': 'ticket',
  'blcoker': 'blocker', 'blokcer': 'blocker',
  // Quality typos
  'coverge': 'coverage', 'covarage': 'coverage', 'covrage': 'coverage',
  'maintainabilty': 'maintainability', 'maintainabiliy': 'maintainability',
  'reliabiity': 'reliability', 'reliabilty': 'reliability',
  // Sprint typos
  'sprnt': 'sprint', 'spirnt': 'sprint',
  'velocty': 'velocity', 'velcoity': 'velocity',
  'burndonw': 'burndown', 'burnwdon': 'burndown',
  // Throughput typos
  'througput': 'throughput', 'throughupt': 'throughput',
  // Showstopper typos
  'showstooper': 'showstopper', 'showstoper': 'showstopper',
  // Resolution typos
  'resoluton': 'resolution', 'resoluion': 'resolution',
  // Synthetic typos
  'synthtetic': 'synthetic', 'synthtic': 'synthetic',
  // Umbrella typos
  'umbella': 'umbrella', 'umbralla': 'umbrella', 'umberlla': 'umbrella',
};

// ============================================================================
// PRE-COMPUTED LOOKUP MAPS (initialized at module load)
// ============================================================================

// Map: stemmed word → category name
const STEMMED_TO_CATEGORY = new Map<string, string>();

// Array of all base words for Levenshtein search
const ALL_INTENT_BASE_WORDS: string[] = [];

// Initialize maps at module load (one-time cost ~1ms)
for (const [category, words] of Object.entries(INTENT_BASE_WORDS)) {
  for (const word of words) {
    const normalizedWord = word.toLowerCase();
    STEMMED_TO_CATEGORY.set(stem(normalizedWord), category);
    ALL_INTENT_BASE_WORDS.push(normalizedWord);
  }
}

// ============================================================================
// STOPWORDS AND LEVENSHTEIN SAFETY
// ============================================================================

/**
 * Common action/question words that should NEVER be matched via Levenshtein
 * These are words that users commonly type that happen to be similar to intent keywords
 *
 * Examples of false positives without blacklist:
 * - "show" → "slow" (performance) - distance 1
 * - "list" → "last" (could match something)
 * - "what" → "that"
 * - "give" → "live"
 * - "find" → "kind"
 * - "from" → "form"
 * - "have" → "hive"
 * - "does" → "does"
 * - "them" → "them"
 */
const LEVENSHTEIN_STOPWORDS = new Set([
  // Common verbs/actions
  'show', 'list', 'give', 'find', 'tell', 'make', 'take', 'have', 'does', 'want',
  'need', 'help', 'view', 'look', 'know', 'work', 'call', 'come', 'goes', 'went',
  'seen', 'been', 'done', 'made', 'gave', 'took', 'told', 'said', 'gets', 'puts',
  // Common question words
  'what', 'when', 'where', 'which', 'whom', 'whose', 'that', 'this', 'them', 'they',
  'these', 'those', 'there', 'here', 'were', 'will', 'with', 'from', 'into', 'over',
  // Common prepositions/articles
  'about', 'above', 'after', 'again', 'also', 'back', 'been', 'both', 'down', 'each',
  'even', 'ever', 'first', 'five', 'four', 'full', 'good', 'great', 'high', 'just',
  'last', 'less', 'like', 'long', 'many', 'more', 'most', 'much', 'must', 'name',
  'next', 'only', 'other', 'over', 'part', 'same', 'some', 'such', 'than', 'then',
  'time', 'very', 'well', 'year', 'your', 'able', 'away', 'best', 'came', 'case',
  // Project-related words that aren't intents
  'cmdm', 'cptk', 'sfdc', 'core', 'apps', 'team', 'user', 'data', 'name', 'info',
]);

/**
 * Minimum word length required for Levenshtein matching
 * Short words have too many false positives (show→slow, list→last, etc.)
 * Typos in short words should be handled by the typo dictionary instead
 */
const MIN_LENGTH_FOR_LEVENSHTEIN = 7;

// ============================================================================
// FUZZY MATCHING HELPER FUNCTIONS
// ============================================================================

/**
 * Apply typo correction from dictionary (Layer 3a)
 * @param word - Word to correct
 * @returns Corrected word or original if no correction found
 */
function correctTypo(word: string): string {
  return INTENT_TYPO_CORRECTIONS[word.toLowerCase()] || word;
}

/**
 * Find similar intent word using Levenshtein distance (Layer 3b)
 * @param word - Word to match
 * @param maxDistance - Maximum edit distance (default: 2)
 * @returns Category name if match found, null otherwise
 */
function findSimilarIntentWord(word: string, maxDistance: number = 2): string | null {
  const lowerWord = word.toLowerCase();

  // Skip words that are too short - high false positive rate
  // Typos in short words should be in the typo dictionary instead
  if (word.length < MIN_LENGTH_FOR_LEVENSHTEIN) return null;

  // Skip stopwords - common action/question words that aren't intent keywords
  if (LEVENSHTEIN_STOPWORDS.has(lowerWord)) return null;

  for (const intentWord of ALL_INTENT_BASE_WORDS) {
    // Skip if length difference is too large (optimization)
    if (Math.abs(word.length - intentWord.length) > maxDistance) continue;

    // Skip matching against short intent words (they cause false positives)
    if (intentWord.length < MIN_LENGTH_FOR_LEVENSHTEIN) continue;

    const distance = levenshteinDistance(lowerWord, intentWord);
    if (distance <= maxDistance) {
      return STEMMED_TO_CATEGORY.get(stem(intentWord)) || null;
    }
  }
  return null;
}

/**
 * Check if a word matches any intent category using 3-layer matching
 * @param word - Single word to check
 * @returns Category name if match found, null otherwise
 */
function matchWordToCategory(word: string): string | null {
  const lowerWord = word.toLowerCase();

  // Skip very short words
  if (lowerWord.length < 3) return null;

  // Layer 2: Stem-based matching (handles plurals like "incidents" → "incident")
  const stemmed = stem(lowerWord);
  const categoryFromStem = STEMMED_TO_CATEGORY.get(stemmed);
  if (categoryFromStem) return categoryFromStem;

  // Layer 3a: Typo dictionary (instant lookup)
  const corrected = correctTypo(lowerWord);
  if (corrected !== lowerWord) {
    const categoryFromCorrected = STEMMED_TO_CATEGORY.get(stem(corrected));
    if (categoryFromCorrected) return categoryFromCorrected;
  }

  // Layer 3b: Levenshtein distance fallback (1-2ms)
  // Use distance 1 for short words (4-5 chars), 2 for longer words
  const maxDistance = lowerWord.length <= 5 ? 1 : 2;
  return findSimilarIntentWord(lowerWord, maxDistance);
}

/**
 * Metric category keyword patterns
 * Each category maps to specific tools and keywords
 */
export const METRIC_CATEGORY_KEYWORDS = {
  // Performance (Datadog APM/RUM)
  performance: [
    /\b(performance|performing|latency|load time|response time|runtime)\b/i,
    /\b(p50|p75|p90|p95|p99|percentile)\b/i,
    /\b(apm|rum|datadog)\b/i,
    /\b(slow|fast|speed|service latency|page load)\b/i,
    // Error rate, throughput, timeout (sync with preClassifier.ts)
    /\b(error\s*rates?|requests?\s*per\s*second|rps|throughput)\b/i,
    /\b(timeout|timeouts|timed?\s*out)\b/i,
  ],

  // Functional (Jira)
  functional: [
    /\b(bug|bugs|defect|defects|issue|issues|ticket|tickets)\b/i,
    /\b(blocker|critical bugs?|production issues?)\b/i,
    /\b(functional quality|functional posture|bug count|open bugs)\b/i,
    // Priority phrases, environment, resolution, trends
    /\b(major|high priority)\s+(bugs?|defects?|issues?)\b/i,
    /\b(qa|production)\s+(bugs?|defects?)\b/i,
    /\b(showstopper|unresolved\s+(bugs?|defects?|issues?)?)\b/i,
    /\b(bug|defect)\s+trends?\b/i,
  ],

  // Quality (SonarQube)
  quality: [
    /\b(code quality|code smell|maintainability|technical debt)\b/i,
    /\b(sonar|sonarqube|coverage|reliability|duplications)\b/i,
    /\b(security hotspot|code vulnerabilit)\b/i,
    // CRITICAL FIX: "security rating" was falling through to vulnerability category
    // because "security" is a base word in vulnerability. These patterns ensure
    // rating queries hit quality BEFORE vulnerability in Layer 1 regex.
    /\b(security\s*rating|reliability\s*rating|maintainability\s*rating|sqale\s*rating)\b/i,
    /\b(security\s*grade|quality\s*gate|lines?\s*of\s*code|ncloc)\b/i,
    /\b(duplication\s*density)\b/i,
    // "quality posture" / "code posture" = SonarQube quality (NOT umbrella/functional)
    /\b(quality\s*posture|code\s*posture)\b/i,
  ],

  // Operational (ServiceNow, Statuspage, Site24x7, Opsgenie)
  operational: [
    /\b(uptime|availability|incident|outage|monitoring)\b/i,
    /\b(p1|p2|change request|alert|sla)\b/i,
    /\b(servicenow|statuspage|site24x7|opsgenie)\b/i,
  ],

  // Infrastructure Assets (Qualys asset inventory, footprint, OS lifecycle)
  infrastructure: [
    /\b(asset count|asset inventory|how many servers|server count|server inventory)\b/i,
    /\b(footprint|hosting distribution|hosting breakdown|cloud percentage)\b/i,
    /\b(supportability|end.of.life|eol|unsupported|out of support)\b/i,
    /\b(cmdb asset|infrastructure asset|asset breakdown)\b/i,
  ],

  // Vulnerability - Infrastructure (Qualys, WIZ)
  vulnerability: [
    /\b(infrastructure vulnerabilit|server vulnerabilit|platform vulnerabilit)\b/i,
    /\b(linux vulnerabilit|windows vulnerabilit|esx vulnerabilit)\b/i,
    /\b(qualys|wiz|server cve|platform security)\b/i,
    // Abbreviated forms and severity+vuln combos
    /\bvulns?\b/i,
    /\b(critical|high|medium)\s+(vuln|vulnerability|vulnerabilities)\b/i,
    /\b(network gear|network device|ip router|ip switch|ip firewall)\b/i,
    /\b(vulnerability|vulnerabilities)\s+.{0,40}\b(server|linux|windows|network|infra)/i,
    /\b(server|linux|windows|network)\s+.{0,40}\b(vulnerability|vulnerabilities|vulns?)\b/i,
    /\b(remediation sla|patch sla|90.day|aging vuln|aged vuln|sla breach)\b/i,
    // Scanner names, cloud-specific
    /\b(vmdr|qualys.was|cloud\s*workload|container\s*securit)\b/i,
    // OS patching — infrastructure domain, not dependency/Snyk
    /\b(os\s*patch|os\s*patches|os\s*patching)\b/i,
    /\b(patch|patches|patching)\s+.{0,30}\b(windows|linux|server|aix|esx)/i,
    /\b(windows|linux|server|aix|esx)\s+.{0,30}\b(patch|patches|patching)\b/i,
  ],

  // Snyk - Dependency/Package Vulnerabilities (NOT code vulnerabilities — those are SonarQube)
  snyk: [
    /\b(snyk|dependency|dependencies|npm vulnerabilit)/i,
    /\b(snyk vulnerabilit|dependency vulnerabilit|vulnerabilit.*dependency)/i, // Explicit snyk/dependency + vulnerability combos
    /\b(package vulnerabilit|external vulnerabilit|cve in dependencies)/i,
    /\b(outdated package|vulnerable package|dependency security)\b/i,
    /\b(lodash|spring-core|maven|nuget|pip)\b/i, // Common package names
    // Fixability, exploit maturity, open source, third-party, library
    // Note: no trailing \b after "vulnerabilit" prefix — allows matching "vulnerabilities"
    /\b(fixable\s*vulnerabilit|patchable\s*vulnerabilit|exploit\s*maturity)/i,
    /\b(open\s*source\s*vulnerabilit|third.party\s*vulnerabilit|library\s*vulnerabilit)/i,
  ],

  // DNS Security (Cisco Umbrella) — 4 tools: security summary, deployment coverage, top threats, domain investigation
  umbrella: [
    // Core brand + product
    /\b(umbrella|cisco umbrella)\b/i,
    // Security summary tool patterns
    /\b(dns security|dns activity|dns investigation|dns posture|dns protection)\b/i,
    /\b(swg|secure web gateway|web gateway)\b/i,
    /\b(dns (summary|overview|dashboard|status))\b/i,
    /\b(endpoint (protection|coverage) .{0,20}(umbrella|dns))\b/i,
    /\b((umbrella|dns) .{0,20}endpoint (protection|coverage))\b/i,
    /\b(security posture .{0,20}(umbrella|dns))\b/i,
    /\b((umbrella|dns) .{0,20}security posture)\b/i,
    /\b(network protection .{0,20}umbrella)\b/i,
    // Deployment coverage tool patterns
    /\b(umbrella .{0,20}(deployment|device|agent|roaming))\b/i,
    /\b((deployment|device|agent) .{0,20}umbrella)\b/i,
    /\b(roaming computer|dns agent)\b/i,
    // Top threats tool patterns
    /\b(domain investigation|domain lookup|whois)\b/i,
    /\b(threat categor|phishing|malware domain|botnet)\b/i,
    /\b(blocked domain|dns blocked|block list|blocklist)\b/i,
    /\b(dga (score|detection)|domain generation)\b/i,
    /\b(malicious domain|uncategorized domain)\b/i,
    // Domain investigation tool patterns
    /\b(is .{1,30} (safe|malicious|blocked|suspicious))\b/i,
    /\b(investigate .{1,30} domain)\b/i,
    /\b(domain .{1,30} (safe|malicious|reputation|categor|security|age))\b/i,
    /\b(check .{1,30} (reputation|domain|safe))\b/i,
    /\b(when was .{1,30} registered)\b/i,
    /\b(who registered .{1,30})\b/i,
    /\b(domain (age|ownership|registration))\b/i,
    /\b(popularity rank)\b/i,
    /\b(\w+\.\w{2,} .{0,15}(safe|malicious|phishing|reputation|suspicious))\b/i,
    /\b((safe|malicious|phishing|reputation|suspicious) .{0,15}\w+\.\w{2,})\b/i,
    // Endpoint-centric queries (no explicit "umbrella" keyword but clearly DNS security context)
    /\b(unprotected|off state|off status)\s*.{0,20}endpoint/i,
    /\bendpoint.{0,20}(unprotected|off state|off status|latest version|version compliance)\b/i,
    /\b(endpoint|device).{0,20}(off state|turned off|disabled)\b/i,
  ],

  // SentinelOne (Endpoint Security / EDR)
  sentinelone: [
    /\b(sentinelone|sentinel one|sentinel\s*1|s1\s*agent)\b/i,
    /\b(edr|endpoint detection|endpoint response|endpoint protection)\b/i,
    /\b(endpoint.{0,15}(security|threat|infected|malware|coverage|compliance))\b/i,
    /\b(agent.{0,15}(version|health|status|coverage|compliance|outdated))\b/i,
    // CMDB-linked queries
    /\bcmdb.{0,15}(coverage|sentinelone|s1|edr)\b/i,
    /\b(sentinelone|s1|edr).{0,15}cmdb\b/i,
    // Unprotected/missing endpoints
    /\b(workstation|endpoint).{0,15}(not installed|missing|unprotected)\b/i,
    /\b(not installed|missing|unprotected).{0,15}(workstation|endpoint|s1|sentinelone|edr)\b/i,
    // Infection queries
    /\binfected.{0,15}(endpoint|agent|workstation)\b/i,
    /\b(endpoint|agent|workstation).{0,15}infected\b/i,
    // Version queries
    /\b(s1|sentinelone|edr).{0,15}(latest|outdated|version)\b/i,
    // Posture / dashboard
    /\bendpoint\s*security\s*posture\b/i,
    /\bedr\s*(posture|status|overview|dashboard)\b/i,
    // Non-compliant
    /\bnon.?compliant.{0,15}(endpoint|workstation)\b/i,
    /\b(endpoint|workstation).{0,15}non.?compliant\b/i,
    // Generic agent/endpoint queries that are S1-specific (not umbrella/dns)
    /\bagent\s*version\s*(compliance|status|outdated)\b/i,
    /\b(how many|which)\s*(endpoints?|workstations?|agents?)\s*(are\s*)?(outdated|behind|stale|infected)\b/i,
    /\b(outdated|stale)\s*(endpoints?|workstations?|agents?)\b/i,
    /\b(endpoint|workstation)\s*(compliance|posture|health)\s*(status|summary|overview|report)?\b/i,
    /\b(infected|compromised|threat)\s*(endpoints?|machines?|workstations?|devices?)\b/i,
    /\b(endpoints?|machines?|workstations?|devices?)\s*(infected|compromised)\b/i,
  ],

  // Silverfort (Identity Security / Service Account Protection)
  silverfort: [
    /\b(silverfort|silver\s*fort)\b/i,
    /\bservice\s*account\s*(protection|security|posture|compliance|risk)\b/i,
    /\b(identity\s*(security|posture|protection))\b/i,
    /\b(mfa\s*(policy|coverage|protection|compliance))\b/i,
    /\b(kerberoasting|as.?rep\s*roasting)\b/i,
    /\b(brute\s*force\s*attack|lateral\s*movement)\b/i,
    /\b(privileged\s*access|highly\s*privileged)\b/i,
    /\b(dormant\s*(account|service))\b/i,
    /\bservice\s*account\s*(dashboard|overview)\b/i,
    /\bidentity\s*(incident|threat|attack)\b/i,
  ],

  // Sprint Data (Jira Agile)
  sprintdata: [
    /\b(sprint|sprints|sprint data|sprint metric|sprint velocity)\b/i,
    /\b(story point|burndown|sprint progress|agile metric)\b/i,
    /\b(team velocity|velocity trend|commitment accuracy|sprint report)\b/i,
  ],

  // Raw Jira Data — individual issues, projects, users, teams, comments
  // (distinct from 'functional' which is aggregated defect/quality metrics)
  jira_data: [
    // Raw issue list queries
    /\b(jira\s+issue|jira\s+ticket|jira\s+task)\b/i,
    // Jira structural entities
    /\b(jira\s+project|jira\s+team|jira\s+user|jira\s+member|jira\s+comment)\b/i,
    // Project names that live in jira_projects table (not application projects)
    /\b(cloud\s+cost\s+optimizer|devops\s+platform|infra\s+ops|security\s+ops|platform\s+ops)\b/i,
    // Issue metadata queries (not defect-severity-focused)
    /\b(issue\s+list|list\s+issues|show\s+issues|all\s+issues)\b/i,
    /\b(issues?\s+by\s+(project|team|user|assignee|priority|status))\b/i,
    /\b(open\s+issues?\s+by|issues?\s+summary\s+by|issue\s+breakdown)\b/i,
    // Comments
    /\b(issue\s+comment|comment\s+on\s+issue|jira\s+comment)\b/i,
    // User / workload
    /\b(developer\s+workload|assignee\s+workload|jira\s+workload)\b/i,
    // Phoenix Engineering team (demo team name)
    /\bphoenix\s+engineering\b/i,
  ],

  // ServiceNow local data — incidents, change requests, CMDB, snow users
  // (distinct from 'operational' which routes to StatusPage/OpsGenie MCP tools)
  servicenow_data: [
    // Incident queries
    /\b(show\s+incident|list\s+incident|open\s+incident|incident\s+list|all\s+incident)\b/i,
    /\b(p1\s+incident|critical\s+incident|high\s+incident|incident\s+by\s+priority)\b/i,
    /\b(incident\s+summary|incident\s+count|how\s+many\s+incident|incident\s+stat)\b/i,
    /\b(who\s+(own|handle|is\s+assigned|is\s+working)\b.*incident)\b/i,
    /\b(incident\s+age|oldest\s+incident|longest.+open)\b/i,
    /\b(unresolved\s+incident|incident\s+backlog)\b/i,
    // Change request queries
    /\b(change\s*request|rfc|request\s*for\s*change|change\s*ticket|change\s*order)\b/i,
    /\b(change\s*management|change\s*summary|change\s*list)\b/i,
    // CMDB queries
    /\b(cmdb\s*(item|asset|server|record|ci\b|cis\b|summar|health|overview|completeness))\b/i,
    /\b(configuration\s*item|config\s*item|cmdb\s*coverage)\b/i,
    // ServiceNow user queries
    /\b(servicenow\s*user|snow\s*user|snow\s*staff|servicenow\s*team)\b/i,
    /\b(incident\s*assignment|assigned\s*to.*incident|who\s*handle.*incident)\b/i,
  ],

  // Team Comparison (Cross-team sprint performance)
  teamcomparison: [
    /\b(compare|comparison)\s+(team|teams)\b/i,
    /\bteam\s+(comparison|ranking|leaderboard|benchmark)\b/i,
    /\btop\s+\d+\s+(performing\s+)?(sprint\s+)?(team|teams)\b/i,  // "top 5 teams", "top 5 performing sprint teams"
    /\b(best|worst|top|bottom)\s+(performing\s+)?(sprint\s+)?(team|teams)\b/i,  // "best sprint teams", "top performing sprint teams"
    /\bcompare\s+[\w\s,]+\s+(and|with|vs\.?|versus)\s+[\w\s,]+\s+teams?\b/i,
    /\b(team|teams)\s+(performance|performanc)\s+(comparison|ranking)\b/i,
    // Broad patterns for comparing multiple entities (likely teams/projects)
    /^compare\s+\w+\s+\w+/i,  // "compare sfdc cmdm..." - starts with compare + 2+ words
    /^compare\s+\w+\s+(and|with|vs\.?|versus)\s+\w+/i,  // "compare X and Y"
    // Dashboard and overview patterns for all teams/apps
    /\b(sprint|team)\s*dashboard\b/i,  // "sprint dashboard", "team dashboard"
    /\ball\s*(teams|apps)\b/i,  // "all teams", "all apps"
    /\bsprint\s*overview\b/i,  // "sprint overview"
    /\bshow\s*all\s*sprints\b/i,  // "show all sprints"
    /\btop\s+\d+\s+(sprint|sprints|apps?)\b/i,  // "top 3 sprints", "top 5 apps"
    /\b(performing|best|top)\s+sprint\s+teams?\b/i,  // "performing sprint teams", "best sprint teams"
    /\bcompare\s+sprint\s+data\b/i,  // "compare sprint data for X vs Y"
    /\bcompare\s+\w+\s+(vs\.?|versus|and)\s+\w+\s+sprint\s+(data|metrics|velocity)\b/i,  // "compare SFDC vs IAM sprint data"
    /\b\w+\s+(vs\.?|versus)\s+\w+\s+sprint\s+(data|metrics|comparison|velocity)\b/i,  // "SFDC vs IAM sprint data"
    /\bsprint\s+(data|metrics)\s+.*\s+(vs\.?|versus|and)\s+/i,  // "sprint data for X vs Y"
    /\b(velocity|sprint)\s+comparison\b/i,  // "velocity comparison", "sprint comparison"
  ],
} as const;

/**
 * Flattened list of all intent keywords for general intent detection
 * Used when we just need to know "does this query have ANY intent?"
 */
export const ALL_INTENT_KEYWORDS = [
  ...METRIC_CATEGORY_KEYWORDS.performance,
  ...METRIC_CATEGORY_KEYWORDS.functional,
  ...METRIC_CATEGORY_KEYWORDS.quality,
  ...METRIC_CATEGORY_KEYWORDS.operational,
  ...METRIC_CATEGORY_KEYWORDS.vulnerability,
  ...METRIC_CATEGORY_KEYWORDS.snyk,
  ...METRIC_CATEGORY_KEYWORDS.infrastructure,
  ...METRIC_CATEGORY_KEYWORDS.sprintdata,
  ...METRIC_CATEGORY_KEYWORDS.teamcomparison,
  ...METRIC_CATEGORY_KEYWORDS.umbrella,
  ...METRIC_CATEGORY_KEYWORDS.sentinelone,
  ...METRIC_CATEGORY_KEYWORDS.jira_data,
  ...METRIC_CATEGORY_KEYWORDS.servicenow_data,
];

/**
 * SQL Agent keywords (Datadog + Snyk + SonarQube + Jira)
 * These tools support multi-project queries natively - NO decomposition needed
 *
 * Used in steps.ts for SQL Agent detection
 */
export const SQL_AGENT_KEYWORDS = [
  ...METRIC_CATEGORY_KEYWORDS.performance,
  ...METRIC_CATEGORY_KEYWORDS.snyk,
  ...METRIC_CATEGORY_KEYWORDS.quality,       // SonarQube SQL Agent (all modes: issues, ratings, vulnerabilities, default)
  ...METRIC_CATEGORY_KEYWORDS.functional,    // Jira SQL Agent (mode="jira")
  ...METRIC_CATEGORY_KEYWORDS.sprintdata,    // Jira SQL Agent (mode="sprint")
];

/**
 * Detect if text contains any intent keyword
 * Uses 3-layer matching: regex (fast) → stem (plurals) → typo (fuzzy)
 *
 * @param text - Text to check for intent keywords
 * @returns true if any intent keyword found
 */
export function hasIntentKeyword(text: string): boolean {
  const trimmed = text.trim().toLowerCase();

  // Layer 1: Fast regex matching (existing patterns) - <0.1ms
  if (ALL_INTENT_KEYWORDS.some(pattern => pattern.test(trimmed))) {
    return true;
  }

  // Layers 2-3: Word-by-word stem and typo matching
  const words = trimmed.split(/\s+/);
  for (const word of words) {
    if (matchWordToCategory(word) !== null) {
      return true;
    }
  }

  return false;
}

/**
 * Detect specific metric category from text
 * Uses 3-layer matching: regex (fast) → stem (plurals) → typo (fuzzy)
 *
 * Precedence order (from intentExtraction.ts line 100):
 * performance > snyk > vulnerability > functional > quality > operational > sprintdata
 *
 * @param text - Text to analyze for metric category
 * @returns Category name or null if no match
 */
export function detectMetricCategory(text: string): string | null {
  const trimmed = text.trim().toLowerCase();

  // Check in priority order
  // IMPORTANT: teamcomparison MUST be checked BEFORE sprintdata to prevent
  // "compare sprint data" from being classified as sprintdata
  // IMPORTANT: jira_data / servicenow_data checked BEFORE functional/operational so that
  // raw-table queries (e.g. "show jira issues for Cloud Cost Optimizer") take the direct-DB
  // path instead of routing to the MCP/LLM tools.
  const categories: (keyof typeof METRIC_CATEGORY_KEYWORDS)[] = [
    'teamcomparison',    // Check first - "compare sprint data for X vs Y" should match teamcomparison
    'umbrella',          // Check early — DNS/domain keywords are specific to Umbrella
    'sentinelone',       // Check early — EDR/endpoint keywords are specific to SentinelOne
    'silverfort',        // Check early — identity/SA/MFA keywords are specific to Silverfort
    'jira_data',         // Check BEFORE functional — raw Jira table queries (jira_issues, jira_projects…)
    'servicenow_data',   // Check BEFORE operational — raw ServiceNow table queries (incidents, cmdb…)
    'performance',
    'snyk',
    'infrastructure',    // Check BEFORE 'vulnerability' — asset/footprint keywords are more specific
    'vulnerability',
    'functional',
    'quality',
    'operational',
    'sprintdata',
  ];

  // Layer 1: Fast regex matching (existing patterns) - <0.1ms
  for (const category of categories) {
    const patterns = METRIC_CATEGORY_KEYWORDS[category];
    if (patterns.some(pattern => pattern.test(trimmed))) {
      return category;
    }
  }

  // Layers 2-3: Word-by-word stem and typo matching
  // Find the category with priority order
  const words = trimmed.split(/\s+/);
  const matchedCategories = new Set<string>();

  for (const word of words) {
    const category = matchWordToCategory(word);
    if (category) {
      matchedCategories.add(category);
    }
  }

  // Tie-breaking: vulnerability queries naturally contain infrastructure terms
  // (server, hosted, platform, etc.) — prefer vulnerability when both match
  if (matchedCategories.has('infrastructure') && matchedCategories.has('vulnerability')) {
    return 'vulnerability';
  }
  // Tie-breaking: "patch"/"patches" maps to vulnerability (OS patching) but could
  // also match snyk via stem collision — prefer vulnerability for infra patching
  if (matchedCategories.has('snyk') && matchedCategories.has('vulnerability')) {
    return 'vulnerability';
  }

  // Return first match in priority order
  for (const category of categories) {
    if (matchedCategories.has(category)) {
      return category;
    }
  }

  return null;
}

/**
 * Check if query matches SQL Agent patterns (Datadog, Snyk, SonarQube, or Jira)
 * Uses 3-layer matching: regex (fast) → stem (plurals) → typo (fuzzy)
 *
 * SQL Agents support multi-project queries natively - NO decomposition needed
 *
 * @param text - Query text to check
 * @returns true if query matches SQL Agent patterns (performance, snyk, quality, functional, or sprintdata)
 */
export function matchesSqlAgent(text: string): boolean {
  const trimmed = text.trim().toLowerCase();

  // Layer 1: Fast regex matching (existing patterns) - <0.1ms
  if (SQL_AGENT_KEYWORDS.some(pattern => pattern.test(trimmed))) {
    return true;
  }

  // Layers 2-3: Word-by-word stem and typo matching
  // SQL Agents = performance + snyk + quality + functional + sprintdata categories
  const sqlAgentCategories = new Set(['performance', 'snyk', 'quality', 'functional', 'sprintdata']);
  const words = trimmed.split(/\s+/);

  for (const word of words) {
    const category = matchWordToCategory(word);
    if (category && sqlAgentCategories.has(category)) {
      return true;
    }
  }

  return false;
}

// ============================================================================
// CACHE DOMAIN KEYWORDS - For semantic cache validation (no schema change)
// Comprehensive patterns from prompts.ts + intentKeywords.ts + MCP server schemas
//
// IMPORTANT: Order matters! More specific patterns MUST be checked BEFORE generic ones
// Example: "code smell" (sonar_issues) must match before "code" or "sonar" (sonar_quality)
// ============================================================================

export const CACHE_DOMAIN_KEYWORDS: Record<string, RegExp[]> = {
  // ══════════════════════════════════════════════════════════════════════════
  // DATADOG - Performance Metrics (APM/RUM)
  // ══════════════════════════════════════════════════════════════════════════
  datadog_perf: [
    /\b(performance|performing|latency|load time|response time|runtime)\b/i,
    /\b(p50|p75|p90|p95|p99|percentile)\b/i,
    /\b(apm|rum|datadog)\b/i,
    /\b(slow|fast|speed|service latency|page load)\b/i,
    // Sync with metric category
    /\b(error\s*rates?|requests?\s*per\s*second|rps|throughput)\b/i,
  ],

  // ══════════════════════════════════════════════════════════════════════════
  // SONARQUBE - Split into 4 distinct domains (CRITICAL for cache accuracy)
  // ══════════════════════════════════════════════════════════════════════════
  // Issues mode (bugs, code smells) - CHECK FIRST (more specific)
  sonar_issues: [
    /\b(code smell|smells?)\b/i,  // "code smell" is DIFFERENT from "code quality"
    /\b(blocker|critical issue|major issue)\b/i,
  ],
  // Vulnerabilities mode (security hotspots) - CHECK SECOND
  sonar_vuln: [
    /\b(security hotspot|code vulnerabilit|sonar.*vulnerabilit)/i,
  ],
  // Ratings mode (A-E grades)
  sonar_ratings: [
    /\b(reliability rating|security rating|maintainability rating|sqale rating)\b/i,
    /\b(coverage|code coverage|test coverage)\b/i,
    // Aliases
    /\b(security\s*grade|quality\s*gate)\b/i,
  ],
  // Quality mode (default) - CHECK LAST (most generic)
  sonar_quality: [
    /\b(code quality|quality metrics|quality posture)\b/i,
    /\b(maintainability|technical debt)\b/i,
    /\b(sonar|sonarqube)\b/i,  // Generic sonar without specific mode
  ],

  // ══════════════════════════════════════════════════════════════════════════
  // SNYK - Dependency/Package Vulnerabilities
  // ══════════════════════════════════════════════════════════════════════════
  snyk_vuln: [
    /\b(snyk)\b/i,  // Explicit snyk mention
    /\b(dependency vulnerabilit|package vulnerabilit|npm vulnerabilit|external vulnerabilit)/i,
    /\b(cve|cwe)\b/i,  // CVE/CWE identifiers
    /\b(vulnerable package|outdated package|dependency security)\b/i,
    // Sync with metric category — no trailing \b after "vulnerabilit" prefix
    /\b(fixable\s*vulnerabilit|patchable\s*vulnerabilit|exploit\s*maturity)/i,
    /\b(open\s*source\s*vulnerabilit|third.party\s*vulnerabilit|library\s*vulnerabilit)/i,
  ],

  // ══════════════════════════════════════════════════════════════════════════
  // JIRA - Bugs/Defects & Sprints (2 distinct domains)
  // ══════════════════════════════════════════════════════════════════════════
  jira_bugs: [
    /\b(bug|bugs|defect|defects|ticket|tickets)\b/i,
    /\b(blocker|critical bug|production issue)\b/i,
    /\b(functional quality|functional posture|bug count|open bugs)\b/i,
    /\b(jira)\b/i,
    // Sync with metric category
    /\b(major|high priority)\s+(bugs?|defects?)\b/i,
    /\b(showstopper|unresolved)\b/i,
  ],
  jira_sprint: [
    /\b(sprint|sprints|sprint data|sprint metric|sprint velocity)\b/i,
    /\b(story point|burndown|sprint progress|agile)\b/i,
    /\b(velocity|commitment accuracy|sprint report)\b/i,
  ],

  // ══════════════════════════════════════════════════════════════════════════
  // OPERATIONAL - Statuspage, Incidents, ServiceNow
  // ══════════════════════════════════════════════════════════════════════════
  statuspage: [
    /\b(uptime|availability|outage|downtime)\b/i,
    /\b(status|statuspage|service status)\b/i,
  ],
  incidents: [
    /\b(incident|incidents)\b/i,
    /\b(p1|p2|p3|p4|p5)\b/i,  // Priority levels
    /\b(service failure|production failure)\b/i,
  ],
  servicenow_change: [
    /\b(change request|change summary|emergency change)\b/i,
    /\b(servicenow|snow)\b/i,
  ],
  servicenow_cmdb: [
    /\b(cmdb|configuration item|asset)\b/i,
  ],

  // ══════════════════════════════════════════════════════════════════════════
  // QUALYS/WIZ - Infrastructure Vulnerabilities
  // ══════════════════════════════════════════════════════════════════════════
  qualys_vuln: [
    /\b(qualys|wiz)\b/i,
    /\b(infrastructure vulnerabilit|server vulnerabilit|platform vulnerabilit)/i,
    /\b(linux vulnerabilit|windows vulnerabilit|esx vulnerabilit)/i,
    // Scanner names
    /\b(vmdr|qualys.was|cloud\s*workload)\b/i,
  ],
  qualys_infra: [
    /\b(asset count|asset inventory|server count|how many servers)\b/i,
    /\b(footprint|hosting distribution|cloud percentage)\b/i,
    /\b(supportability|end.of.life|eol|unsupported|out of support)\b/i,
  ],

  // ══════════════════════════════════════════════════════════════════════════
  // CISCO UMBRELLA - DNS Security (org-wide, no project name)
  // ══════════════════════════════════════════════════════════════════════════
  umbrella_security: [
    /\b(umbrella|cisco umbrella)\b/i,
    /\b(dns security|dns posture|dns protection|dns summary)\b/i,
    /\b(swg|secure web gateway|web gateway)\b/i,
    /\b(endpoint (coverage|protection) .{0,20}(umbrella|dns))\b/i,
    /\b(security posture .{0,20}(umbrella|dns))\b/i,
    /\b(unprotected|off state).{0,20}endpoint/i,
    /\bendpoint.{0,20}(off state|turned off|disabled)\b/i,
  ],
  umbrella_deployment: [
    /\b(umbrella .{0,20}(deployment|device|agent|roaming|version|compliance))\b/i,
    /\b((deployment|device|agent|roaming) .{0,20}umbrella)\b/i,
    /\b(roaming computer|dns agent|version compliance .{0,20}umbrella)\b/i,
  ],
  umbrella_threats: [
    /\b(umbrella .{0,20}(block|threat|domain))\b/i,
    /\b(blocked domain|block list|blocklist|dga)\b/i,
    /\b(threat categor|security categor)\b/i,
    /\b(domain investigation|whois|malicious domain)\b/i,
  ],

  // ══════════════════════════════════════════════════════════════════════════
  // SENTINELONE - Endpoint Security (org-wide, no project name)
  // ══════════════════════════════════════════════════════════════════════════
  sentinelone_deployment: [
    /\b(sentinelone|s1|edr).{0,20}(deployment|installed|coverage|agent count)\b/i,
    /\b(deployment|installation|coverage).{0,20}(sentinelone|s1|edr)\b/i,
    /\b(not installed|missing.{0,10}(s1|sentinelone|edr|agent))\b/i,
    /\bcmdb.{0,15}(coverage|sentinelone|s1|edr)\b/i,
  ],
  sentinelone_compliance: [
    /\b(sentinelone|s1|edr).{0,20}(compliance|compliant|outdated|version)\b/i,
    /\b(compliance|version).{0,20}(sentinelone|s1|edr)\b/i,
    /\bnon.?compliant.{0,15}(endpoint|workstation)\b/i,
    /\bagent\s*version\s*(compliance|status|outdated)\b/i,
    /\b(outdated|stale)\s*(endpoints?|workstations?|agents?)\b/i,
    /\b(endpoint|workstation)\s*compliance\b/i,
  ],
  sentinelone_security: [
    /\b(sentinelone|sentinel one|sentinel\s*1|s1\s*agent)\b/i,
    /\b(edr|endpoint detection|endpoint response)\b/i,
    /\b(endpoint.{0,15}(security|protection|coverage|compliance))\b/i,
    /\binfected.{0,15}(endpoint|agent|workstation)\b/i,
    /\b(endpoint|workstation).{0,15}infected\b/i,
    /\bedr\s*(posture|status|overview|dashboard)\b/i,
    /\bendpoint\s*security\s*posture\b/i,
    /\b(infected|compromised)\s*(endpoints?|machines?|workstations?)\b/i,
  ],

  // ══════════════════════════════════════════════════════════════════════════
  // GENERAL POSTURE (Multi-tool)
  // ══════════════════════════════════════════════════════════════════════════
  security_posture: [
    /\b(security posture|security status|overall security)\b/i,
  ],
  quality_posture: [
    /\b(quality posture|overall quality)\b/i,
  ],
};

/**
 * Detect the cache domain of a question for validation
 * Returns the most specific domain match, or null if no match
 *
 * IMPORTANT: Order matters! More specific domains checked FIRST:
 * - "code smell" (sonar_issues) before "code" or "sonar" (sonar_quality)
 * - "sprint" (jira_sprint) before "jira" (jira_bugs)
 * - "incident" (incidents) before "status" (statuspage)
 *
 * @param text - Question text
 * @returns Domain key (e.g., "sonar_quality", "sonar_issues") or null
 */
export function detectCacheDomain(text: string): string | null {
  if (!text) return null;
  const lower = text.toLowerCase();

  // Check domains in SPECIFICITY ORDER (most specific FIRST)
  const domainOrder = [
    // SonarQube - specific modes before generic
    'sonar_issues',     // "code smell" BEFORE "sonar"
    'sonar_vuln',       // "security hotspot" BEFORE "sonar"
    'sonar_ratings',    // "reliability rating" BEFORE "sonar"
    'sonar_quality',    // Generic sonar (default)

    // Snyk - explicit tool name
    'snyk_vuln',

    // Jira - sprint before generic bugs
    'jira_sprint',      // "sprint" BEFORE "jira"
    'jira_bugs',        // Generic jira/bugs

    // Operational - specific before generic
    'incidents',        // "incident" BEFORE "status"
    'statuspage',       // "uptime", "availability"
    'servicenow_cmdb',  // "cmdb" BEFORE "servicenow"
    'servicenow_change',// Generic servicenow

    // Qualys/WIZ - infra before vuln (more specific first)
    'qualys_infra',
    'qualys_vuln',

    // Cisco Umbrella - specific before generic security posture
    'umbrella_security',
    'umbrella_deployment',
    'umbrella_threats',

    // SentinelOne - specific before generic
    'sentinelone_deployment',
    'sentinelone_compliance',
    'sentinelone_security',

    // Datadog
    'datadog_perf',

    // General posture (most generic - last)
    'security_posture',
    'quality_posture',
  ];

  for (const domain of domainOrder) {
    const patterns = CACHE_DOMAIN_KEYWORDS[domain];
    if (patterns?.some(regex => regex.test(lower))) {
      return domain;
    }
  }
  return null;  // No domain detected - allow generic cache matching
}

// ============================================================================
// COMPOUND INTENT NORMALIZATION
// ============================================================================

/**
 * Normalize compound intent phrases that LLMs incorrectly split into separate
 * comma-delimited items.
 *
 * Problem: LLM returns "vulnerabilities, dependencies" as 2 intents, but
 * semantically this is a single "snyk" intent (dependency vulnerabilities).
 *
 * Classification rules:
 * - "vulnerability" + "dependency/dependencies" → "dependency vulnerabilities" (snyk)
 * - "external vulnerability" → snyk
 * - "code vulnerability" → sonarqube (quality)
 * - bare "vulnerability" → infrastructure/qualys
 *
 * @param intentString - Raw comma-separated intent string from LLM
 * @returns Normalized intent string with compound phrases collapsed
 */
export function normalizeCompoundIntents(intentString: string): string {
  if (!intentString) return intentString;

  let result = intentString;

  // "vulnerabilit*" + comma + "dependenc*" → "dependency vulnerabilities" (snyk)
  // Handles: "vulnerabilities, dependencies", "vulnerability, dependency", etc.
  result = result.replace(/\b(vulnerabilit\w*)\s*,\s*(dependenc\w*)\b/gi, 'dependency vulnerabilities');
  result = result.replace(/\b(dependenc\w*)\s*,\s*(vulnerabilit\w*)\b/gi, 'dependency vulnerabilities');

  return result;
}

// ============================================================================
// EXPORTS FOR TESTING
// ============================================================================

export const _testing = {
  INTENT_BASE_WORDS,
  INTENT_TYPO_CORRECTIONS,
  STEMMED_TO_CATEGORY,
  ALL_INTENT_BASE_WORDS,
  LEVENSHTEIN_STOPWORDS,
  MIN_LENGTH_FOR_LEVENSHTEIN,
  correctTypo,
  findSimilarIntentWord,
  matchWordToCategory,
  CACHE_DOMAIN_KEYWORDS,
  detectCacheDomain,
  normalizeCompoundIntents,
};
