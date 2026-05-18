/**
 * Question Generator for Suggested Questions API
 *
 * Generates randomized, contextual questions to help users discover platform capabilities.
 * Supports user personalization based on question history.
 */

import { v4 as uuidv4 } from "uuid";
import { readFile } from "fs/promises";
import path from "path";

// ============================================================================
// TYPE DEFINITIONS
// ============================================================================

export interface QuestionTemplate {
  id: string;
  pattern: string;
  category: "performance" | "functional" | "quality" | "operational" | "vulnerability" | "sprintdata";
  requiresProject: boolean;
  requiresTime: boolean;
  weight: number;
}

export interface GeneratedQuestion {
  id: string;
  text: string;
  category: string;
  project?: string;
  time_period?: string;
}

interface TimePeriod {
  text: string;
  days: number;
}

interface ProjectMapping {
  [projectName: string]: any;
}

// ============================================================================
// RANDOMIZATION CONSTANTS
// ============================================================================

export const VERBS = [
  "Show me",
  "Display",
  "Describe",
  "What is",
  "What are",
  "Get",
  "Tell me about",
  "Analyze",
  "Summarize",
  "Review",
];

export const TIME_PERIODS: TimePeriod[] = [
  { text: "last week", days: 7 },
  { text: "last 2 weeks", days: 14 },
  { text: "last month", days: 30 },
  { text: "last 30 days", days: 30 },
  { text: "last 45 days", days: 45 },
  { text: "last quarter", days: 90 },
  { text: "last 3 months", days: 90 },
  { text: "last 6 months", days: 180 },
  { text: "last year", days: 365 },
  { text: "last 7 days", days: 7 },
  { text: "last 14 days", days: 14 },
  { text: "last 60 days", days: 60 },
  { text: "last 90 days", days: 90 },
  { text: "recently", days: 7 },
  { text: "in the past month", days: 30 },
];

export const LATENCY_METRICS = [
  "P95 latency",
  "P99 latency",
  "P50 latency",
  "response time",
  "load time",
  "performance",
  "latency breakdown",
  "runtime metrics",
];

export const SEVERITIES = ["critical", "blocker", "high", "major"];

export const PLATFORMS = [
  "Windows",
  "Linux",
  "ESX",
  "VMware",
  "AIX",
  "Router",
  "Switch",
  "Firewall",
];

// ============================================================================
// QUESTION TEMPLATES (48 templates across 6 categories)
// ============================================================================

export const TEMPLATES: QuestionTemplate[] = [
  // PERFORMANCE (10 templates, weight 30%)
  { id: "perf_1", pattern: "{verb} P95 latency for {project} {time}", category: "performance", requiresProject: true, requiresTime: true, weight: 3 },
  { id: "perf_2", pattern: "{verb} performance for {project} {time}", category: "performance", requiresProject: true, requiresTime: true, weight: 3 },
  { id: "perf_3", pattern: "{verb} response time for {project}", category: "performance", requiresProject: true, requiresTime: false, weight: 3 },
  { id: "perf_4", pattern: "What is the {latency_metric} for {project} {time}", category: "performance", requiresProject: true, requiresTime: true, weight: 3 },
  { id: "perf_5", pattern: "{verb} APM metrics for {project}", category: "performance", requiresProject: true, requiresTime: false, weight: 3 },
  { id: "perf_6", pattern: "How fast is {project}?", category: "performance", requiresProject: true, requiresTime: false, weight: 3 },
  { id: "perf_7", pattern: "{verb} latency breakdown for {project} {time}", category: "performance", requiresProject: true, requiresTime: true, weight: 3 },
  { id: "perf_8", pattern: "{verb} performance trend for {project} {time}", category: "performance", requiresProject: true, requiresTime: true, weight: 3 },
  { id: "perf_9", pattern: "Top 5 slowest applications {time}", category: "performance", requiresProject: false, requiresTime: true, weight: 3 },
  { id: "perf_10", pattern: "{verb} {latency_metric} for {project}", category: "performance", requiresProject: true, requiresTime: false, weight: 3 },

  // FUNCTIONAL (8 templates, weight 20%)
  { id: "func_1", pattern: "{verb} bugs in {project} {time}", category: "functional", requiresProject: true, requiresTime: true, weight: 2 },
  { id: "func_2", pattern: "{verb} critical defects for {project}", category: "functional", requiresProject: true, requiresTime: false, weight: 2 },
  { id: "func_3", pattern: "{verb} open Jira tickets for {project}", category: "functional", requiresProject: true, requiresTime: false, weight: 2 },
  { id: "func_4", pattern: "{verb} production issues {time}", category: "functional", requiresProject: false, requiresTime: true, weight: 2 },
  { id: "func_5", pattern: "{verb} blocker bugs for {project}", category: "functional", requiresProject: true, requiresTime: false, weight: 2 },
  { id: "func_6", pattern: "What are the {severity} issues for {project}", category: "functional", requiresProject: true, requiresTime: false, weight: 2 },
  { id: "func_7", pattern: "{verb} bug count for {project} {time}", category: "functional", requiresProject: true, requiresTime: true, weight: 2 },
  { id: "func_8", pattern: "{verb} defects in {project} {time}", category: "functional", requiresProject: true, requiresTime: true, weight: 2 },

  // QUALITY (8 templates, weight 20%)
  { id: "qual_1", pattern: "{verb} code quality for {project}", category: "quality", requiresProject: true, requiresTime: false, weight: 2 },
  { id: "qual_2", pattern: "{verb} SonarQube analysis for {project}", category: "quality", requiresProject: true, requiresTime: false, weight: 2 },
  { id: "qual_3", pattern: "{verb} technical debt for {project}", category: "quality", requiresProject: true, requiresTime: false, weight: 2 },
  { id: "qual_4", pattern: "{verb} code coverage for {project}", category: "quality", requiresProject: true, requiresTime: false, weight: 2 },
  { id: "qual_5", pattern: "{verb} maintainability rating for {project}", category: "quality", requiresProject: true, requiresTime: false, weight: 2 },
  { id: "qual_6", pattern: "{verb} code smells in {project}", category: "quality", requiresProject: true, requiresTime: false, weight: 2 },
  { id: "qual_7", pattern: "What is the reliability rating for {project}", category: "quality", requiresProject: true, requiresTime: false, weight: 2 },
  { id: "qual_8", pattern: "{verb} security hotspots for {project}", category: "quality", requiresProject: true, requiresTime: false, weight: 2 },

  // OPERATIONAL (6 templates, weight 10%)
  { id: "ops_1", pattern: "{verb} uptime for {project} {time}", category: "operational", requiresProject: true, requiresTime: true, weight: 1 },
  { id: "ops_2", pattern: "{verb} P1 incidents for {project}", category: "operational", requiresProject: true, requiresTime: false, weight: 1 },
  { id: "ops_3", pattern: "{verb} ServiceNow tickets for {project}", category: "operational", requiresProject: true, requiresTime: false, weight: 1 },
  { id: "ops_4", pattern: "{verb} outages for {project} {time}", category: "operational", requiresProject: true, requiresTime: true, weight: 1 },
  { id: "ops_5", pattern: "{verb} availability for {project}", category: "operational", requiresProject: true, requiresTime: false, weight: 1 },
  { id: "ops_6", pattern: "{verb} alerts for {project} {time}", category: "operational", requiresProject: true, requiresTime: true, weight: 1 },

  // VULNERABILITY (8 templates, weight 10%)
  { id: "vuln_1", pattern: "{verb} vulnerabilities for {platform} servers", category: "vulnerability", requiresProject: false, requiresTime: false, weight: 1 },
  { id: "vuln_2", pattern: "{verb} security issues for {platform} {time}", category: "vulnerability", requiresProject: false, requiresTime: true, weight: 1 },
  { id: "vuln_3", pattern: "{verb} Snyk vulnerabilities for {project}", category: "vulnerability", requiresProject: true, requiresTime: false, weight: 1 },
  { id: "vuln_4", pattern: "{verb} CVE issues for {project}", category: "vulnerability", requiresProject: true, requiresTime: false, weight: 1 },
  { id: "vuln_5", pattern: "{platform} vulnerability summary", category: "vulnerability", requiresProject: false, requiresTime: false, weight: 1 },
  { id: "vuln_6", pattern: "{verb} critical vulnerabilities on {platform}", category: "vulnerability", requiresProject: false, requiresTime: false, weight: 1 },
  { id: "vuln_7", pattern: "{verb} dependency vulnerabilities for {project} {time}", category: "vulnerability", requiresProject: true, requiresTime: true, weight: 1 },
  { id: "vuln_8", pattern: "{verb} SNYK analysis for {project}", category: "vulnerability", requiresProject: true, requiresTime: false, weight: 1 },

  // SPRINTDATA (6 templates, weight 10%)
  { id: "sprint_1", pattern: "{verb} sprint velocity for {project}", category: "sprintdata", requiresProject: true, requiresTime: false, weight: 1 },
  { id: "sprint_2", pattern: "{verb} story points for {project}", category: "sprintdata", requiresProject: true, requiresTime: false, weight: 1 },
  { id: "sprint_3", pattern: "{verb} burndown for {project}", category: "sprintdata", requiresProject: true, requiresTime: false, weight: 1 },
  { id: "sprint_4", pattern: "{verb} team velocity for {project}", category: "sprintdata", requiresProject: true, requiresTime: false, weight: 1 },
  { id: "sprint_5", pattern: "{verb} sprint progress for {project}", category: "sprintdata", requiresProject: true, requiresTime: false, weight: 1 },
  { id: "sprint_6", pattern: "{verb} agile metrics for {project}", category: "sprintdata", requiresProject: true, requiresTime: false, weight: 1 },
];

// ============================================================================
// HELPER FUNCTIONS
// ============================================================================

/**
 * Random choice from array
 */
export function randomChoice<T>(array: T[]): T {
  return array[Math.floor(Math.random() * array.length)]!;
}

/**
 * Random sample from array (without replacement)
 */
export function randomSample<T>(array: T[], count: number): T[] {
  const shuffled = [...array].sort(() => Math.random() - 0.5);
  return shuffled.slice(0, Math.min(count, array.length));
}

/**
 * Weighted random sampling
 */
export function weightedRandomSample(templates: QuestionTemplate[]): QuestionTemplate {
  const totalWeight = templates.reduce((sum, t) => sum + t.weight, 0);
  let random = Math.random() * totalWeight;

  for (const template of templates) {
    random -= template.weight;
    if (random <= 0) {
      return template;
    }
  }

  return templates[templates.length - 1]!; // Fallback
}

/**
 * Extract display name from canonical project name
 *
 * Examples:
 * - "demo/bookfairs-cptk" → "CPTK"
 * - "mqseries/messagebroker/ics" → "ICS"
 * - "schl cmdm" → "CMDM"
 * - "aem-corp" → "AEM Corp"
 * - "kafka" → "Kafka"
 * - "core services" → "Core Services"
 * - "is common services" → "IS Common Services"
 * - "amazon mq" → "Amazon MQ"
 * - "aso_tcb" → "ASO TCB"
 * - "mydemo" → "MyDemo"
 */
function getProjectDisplayName(canonicalName: string): string {
  // Known prefixes to strip (organizational prefixes)
  const PREFIXES_TO_STRIP = ["schl", "demo"];

  // Known acronyms that should always be uppercase
  const KNOWN_ACRONYMS = new Set([
    "aem", "api", "aso", "ca", "cmdm", "cptk", "db", "ebs", "ecms",
    "erp", "iam", "ics", "is", "mq", "nwri", "otc", "otm", "pmdm",
    "pos", "sfdc", "sftp", "tcb", "ui", "us", "wmi"
  ]);

  // Special compound words with known casing
  const SPECIAL_COMPOUNDS: Record<string, string> = {
    "mydemo": "MyDemo",
    "fatpipe": "Fatpipe"
  };

  // Step 1: Split by slash and get the last segment
  const segments = canonicalName.split("/");
  const lastSegment = segments[segments.length - 1] || canonicalName;

  // Step 2: Handle hyphenated names
  // "bookfairs-cptk" → use last part "cptk" if it's an acronym
  // "aem-corp" → "aem corp" (convert to space-separated)
  let normalized = lastSegment;
  if (lastSegment.includes("-") && !lastSegment.includes(" ")) {
    const hyphenParts = lastSegment.split("-");
    const lastPart = hyphenParts[hyphenParts.length - 1] || "";
    const lastPartLower = lastPart.toLowerCase();

    // If last part is a known acronym and first part is longer, use just the acronym
    if (KNOWN_ACRONYMS.has(lastPartLower) && hyphenParts.length === 2) {
      const firstPart = hyphenParts[0] || "";
      if (firstPart.length > lastPart.length) {
        normalized = lastPart;
      } else {
        // Both parts are similar length, keep as space-separated
        normalized = hyphenParts.join(" ");
      }
    } else {
      // Convert hyphens to spaces for uniform processing
      normalized = hyphenParts.join(" ");
    }
  }

  // Step 3: Handle underscores (e.g., "aso_tcb" → "aso tcb")
  normalized = normalized.replace(/_/g, " ");

  // Step 4: Split into words
  const words = normalized.split(" ").filter(w => w.length > 0);

  // Step 5: Strip known prefixes (e.g., "schl cmdm" → "cmdm")
  let finalWords = words;
  if (words.length >= 2) {
    const firstWord = words[0]?.toLowerCase() || "";
    if (PREFIXES_TO_STRIP.includes(firstWord)) {
      finalWords = words.slice(1);
    }
  }

  // Step 6: Format each word appropriately
  const formattedWords = finalWords.map(word => {
    const lowerWord = word.toLowerCase();

    // Check for special compound words
    if (SPECIAL_COMPOUNDS[lowerWord]) {
      return SPECIAL_COMPOUNDS[lowerWord];
    }

    // Known acronyms are uppercase
    if (KNOWN_ACRONYMS.has(lowerWord)) {
      return lowerWord.toUpperCase();
    }

    // Title case for all other words (don't assume short words are acronyms)
    return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
  });

  return formattedWords.join(" ");
}

/**
 * Fill template pattern with random values
 */
export function fillTemplate(
  template: QuestionTemplate,
  options: {
    verb: string;
    latency_metric: string;
    project: string;
    time: TimePeriod;
    severity: string;
    platform: string;
  }
): string {
  let text = template.pattern;

  // Extract display-friendly project name (e.g., "demo/bookfairs-cptk" → "CPTK")
  const projectDisplayName = getProjectDisplayName(options.project);

  text = text.replace("{verb}", options.verb);
  text = text.replace("{latency_metric}", options.latency_metric);
  text = text.replace("{project}", projectDisplayName);
  text = text.replace("{time}", template.requiresTime ? ` in the ${options.time.text}` : "");
  text = text.replace("{severity}", options.severity);
  text = text.replace("{platform}", options.platform);

  // Clean up extra spaces
  text = text.replace(/\s+/g, " ").trim();

  return text;
}

/**
 * Load project mapping from JSON file
 */
async function loadProjectMapping(): Promise<string[]> {
  try {
    const projectMappingPath = path.join(
      process.cwd(),
      "src",
      "data",
      "projectMapping.json"
    );

    const data = await readFile(projectMappingPath, "utf-8");
    const mapping: ProjectMapping = JSON.parse(data);

    // Return project names (keys)
    return Object.keys(mapping);
  } catch (error) {
    console.error("[QuestionGenerator] Error loading project mapping:", error);
    // Fallback: return a few default projects
    return [
      "schl cmdm",
      "sfdc",
      "demo/bookfairs-cptk",
      "core services",
      "payment portal",
    ];
  }
}

/**
 * Check if question is meaningful (not a greeting or too short)
 */
function isMeaningfulQuestion(question: string): boolean {
  const trimmed = question.trim().toLowerCase();
  const wordCount = trimmed.split(/\s+/).length;

  // Must have more than 4 words
  if (wordCount <= 4) {
    return false;
  }

  // Filter out greetings and common short phrases
  const greetings = ["hi", "hello", "hey", "thanks", "thank you", "ok", "okay"];
  const firstWord = trimmed.split(/\s+/)[0] || "";

  if (greetings.includes(firstWord) || greetings.includes(trimmed)) {
    return false;
  }

  return true;
}

/**
 * Get user's personalization data from history
 *
 * Returns:
 * - previousQuestions: Actual questions user asked before (meaningful ones)
 * - favoriteProjects: Top projects from user history (canonical names from projectMapping.json)
 */
async function getUserPersonalizationData(user_email: string): Promise<{
  previousQuestions: string[];
  favoriteProjects: string[];
}> {
  try {
    // Import dependencies dynamically to avoid circular dependencies
    const { pgSessionClient } = await import("../../setup");
    const { checkForProjectNameMapping } = await import("../../helpers");

    // Query user's recent sessions (last 50)
    const query = `
      SELECT question, metadata
      FROM annotetreporting.user_sessions
      WHERE user_email = $1
      ORDER BY created_at DESC
      LIMIT 50;
    `;

    const pool = await pgSessionClient.getPGPool();
    const client = await pool.connect();

    try {
      const result = await client.query(query, [user_email]);

      // Extract meaningful previous questions
      const previousQuestions: string[] = [];
      const projectCounts = new Map<string, number>();

      // Path to projectMapping.json
      const projectMappingPath = path.join(
        process.cwd(),
        "src",
        "data",
        "projectMapping.json"
      );

      for (const row of result.rows) {
        // Collect meaningful previous questions
        const question = row.question;
        if (question && typeof question === "string" && isMeaningfulQuestion(question)) {
          previousQuestions.push(question.trim());
        }

        // Count project frequencies (using NORMALIZED canonical names)
        const projectNames = row.metadata?.project_names || [];
        for (const project of projectNames) {
          if (project && typeof project === "string" && project.trim()) {
            // Normalize project name using fuzzy matching (94% threshold)
            const canonicalName = await checkForProjectNameMapping(
              project.trim(),
              projectMappingPath,
              94
            );

            if (canonicalName) {
              projectCounts.set(
                canonicalName,
                (projectCounts.get(canonicalName) || 0) + 1
              );
            }
          }
        }
      }

      // Get top 5 most frequent projects
      const favoriteProjects = Array.from(projectCounts.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5)
        .map(([project]) => project);

      console.log(`[QuestionGenerator] User ${user_email}:`, {
        previousQuestions: previousQuestions.length,
        favoriteProjects: favoriteProjects.length
      });

      return { previousQuestions, favoriteProjects };
    } finally {
      client.release();
    }
  } catch (error) {
    console.error("[QuestionGenerator] Error fetching user data:", error);
    return { previousQuestions: [], favoriteProjects: [] };
  }
}

/**
 * Clean up question text by removing card context and limiting length
 *
 * @param questionText - Raw question text from database
 * @returns Cleaned question text suitable for display
 */
function cleanQuestionText(questionText: string): string {
  let cleaned = questionText.trim();

  // Remove "card header:" prefix if present
  // Pattern: "card header: [header text]. user question: [actual question]"
  const cardHeaderMatch = cleaned.match(/^card header:.*?user question:\s*(.+)$/i);
  if (cardHeaderMatch && cardHeaderMatch[1]) {
    cleaned = cardHeaderMatch[1].trim();
  }

  // Limit length to 150 characters (for UI display)
  if (cleaned.length > 150) {
    cleaned = cleaned.substring(0, 147) + "...";
  }

  return cleaned;
}

/**
 * Generate questions from user's previous question history
 *
 * @param previousQuestions - Array of user's previous meaningful questions
 * @param count - Number of questions to select
 * @returns Array of questions formatted as GeneratedQuestion objects
 */
function selectPreviousQuestions(
  previousQuestions: string[],
  count: number
): GeneratedQuestion[] {
  if (previousQuestions.length === 0 || count === 0) {
    return [];
  }

  // Filter by RAW word count first (≤15 words), then clean
  // This filters out questions with card context before cleaning
  const filteredAndCleaned = previousQuestions
    .filter(text => {
      const wordCount = text.trim().split(/\s+/).length;
      return wordCount <= 15; // ✅ Check RAW question word count first
    })
    .map(text => cleanQuestionText(text)); // Then clean the questions that passed

  if (filteredAndCleaned.length === 0) {
    return [];
  }

  // Randomly sample from filtered questions (without replacement)
  const selected = randomSample(filteredAndCleaned, count);

  // Convert to GeneratedQuestion format
  return selected.map(text => ({
    id: uuidv4(),
    text: text,
    category: "previous", // Mark as previous question
  }));
}

/**
 * Deduplicate questions (in case of randomization collisions)
 */
export function deduplicateQuestions(questions: GeneratedQuestion[]): GeneratedQuestion[] {
  const seen = new Set<string>();
  const unique: GeneratedQuestion[] = [];

  for (const question of questions) {
    const key = question.text.toLowerCase().trim();
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(question);
    }
  }

  return unique;
}

// ============================================================================
// MAIN GENERATION FUNCTION
// ============================================================================

/**
 * Generate suggested questions
 *
 * NEW STRATEGY:
 * - 10-20% from user's previous questions (meaningful ones, >4 words)
 * - 20-30% from user's favorite projects (based on history)
 * - 50-70% random questions (for discovery)
 *
 * @param count - Number of questions to generate (1-50)
 * @param userEmail - Optional user email for personalization
 * @returns Array of generated questions
 */
export async function generateSuggestedQuestions(
  count: number,
  userEmail?: string,
  allowedCategories?: string[]
): Promise<GeneratedQuestion[]> {
  // Validate count
  if (count < 1 || count > 50) {
    throw new Error("Count must be between 1 and 50");
  }

  // Filter templates by allowed categories (if specified)
  // FIX: Empty array means "no categories allowed" → return empty (fail-closed for unknown roles)
  if (allowedCategories && allowedCategories.length === 0) {
    console.log(`[QuestionGenerator] Empty allowedCategories — returning empty (role has no permissions)`);
    return [];
  }
  const filteredTemplates = allowedCategories
    ? TEMPLATES.filter(t => allowedCategories.includes(t.category))
    : TEMPLATES;

  if (filteredTemplates.length === 0) {
    console.warn(`[QuestionGenerator] No templates match allowed categories: [${allowedCategories?.join(", ")}]`);
    return [];
  }

  const allProjects = await loadProjectMapping();
  const questions: GeneratedQuestion[] = [];

  // If no user email, generate fully random questions
  if (!userEmail) {
    const projects = randomSample(allProjects, count);

    for (let i = 0; i < count; i++) {
      const template = weightedRandomSample(filteredTemplates);
      const project = projects[i % projects.length]!;

      const questionText = fillTemplate(template, {
        verb: randomChoice(VERBS),
        latency_metric: randomChoice(LATENCY_METRICS),
        project,
        time: randomChoice(TIME_PERIODS),
        severity: randomChoice(SEVERITIES),
        platform: randomChoice(PLATFORMS),
      });

      questions.push({
        id: uuidv4(),
        text: questionText,
        category: template.category,
        project: template.requiresProject ? project : undefined,
        time_period: template.requiresTime ? randomChoice(TIME_PERIODS).text : undefined,
      });
    }

    return deduplicateQuestions(questions).slice(0, count);
  }

  // Get user personalization data (previous questions + favorite projects)
  const { previousQuestions, favoriteProjects } = await getUserPersonalizationData(userEmail);

  // Calculate distribution (using midpoints: 15%, 25%, 60%)
  const previousCount = Math.min(
    Math.floor(count * 0.15), // 15% from previous questions
    previousQuestions.length   // Can't exceed available previous questions
  );

  const favoriteCount = favoriteProjects.length > 0
    ? Math.floor(count * 0.25)  // 25% from favorite projects
    : 0;

  const randomCount = count - previousCount - favoriteCount; // Rest is random

  console.log(`[QuestionGenerator] Distribution for ${userEmail}:`, {
    total: count,
    previous: previousCount,
    favorite: favoriteCount,
    random: randomCount,
    availablePrevious: previousQuestions.length,
    availableFavorites: favoriteProjects.length
  });

  // 1. Add previous questions (10-20%)
  if (previousCount > 0) {
    const prevQuestions = selectPreviousQuestions(previousQuestions, previousCount);
    questions.push(...prevQuestions);
  }

  // 2. Generate questions from favorite projects (20-30%)
  if (favoriteCount > 0 && favoriteProjects.length > 0) {
    const favoriteProjectSample = randomSample(favoriteProjects, favoriteCount);

    for (let i = 0; i < favoriteCount; i++) {
      const template = weightedRandomSample(filteredTemplates);
      const project = favoriteProjectSample[i % favoriteProjectSample.length]!;

      const questionText = fillTemplate(template, {
        verb: randomChoice(VERBS),
        latency_metric: randomChoice(LATENCY_METRICS),
        project,
        time: randomChoice(TIME_PERIODS),
        severity: randomChoice(SEVERITIES),
        platform: randomChoice(PLATFORMS),
      });

      questions.push({
        id: uuidv4(),
        text: questionText,
        category: template.category,
        project: template.requiresProject ? project : undefined,
        time_period: template.requiresTime ? randomChoice(TIME_PERIODS).text : undefined,
      });
    }
  }

  // 3. Generate random questions (50-70%)
  if (randomCount > 0) {
    // Exclude favorite projects from random selection to ensure diversity
    const randomProjects = favoriteProjects.length > 0
      ? allProjects.filter(p => !favoriteProjects.includes(p))
      : allProjects;

    const randomProjectSample = randomSample(randomProjects, randomCount);

    for (let i = 0; i < randomCount; i++) {
      const template = weightedRandomSample(filteredTemplates);
      const project = randomProjectSample[i % randomProjectSample.length]!;

      const questionText = fillTemplate(template, {
        verb: randomChoice(VERBS),
        latency_metric: randomChoice(LATENCY_METRICS),
        project,
        time: randomChoice(TIME_PERIODS),
        severity: randomChoice(SEVERITIES),
        platform: randomChoice(PLATFORMS),
      });

      questions.push({
        id: uuidv4(),
        text: questionText,
        category: template.category,
        project: template.requiresProject ? project : undefined,
        time_period: template.requiresTime ? randomChoice(TIME_PERIODS).text : undefined,
      });
    }
  }

  // Deduplicate and return (shuffle to mix previous/favorite/random)
  const uniqueQuestions = deduplicateQuestions(questions);
  const shuffled = uniqueQuestions.sort(() => Math.random() - 0.5);
  return shuffled.slice(0, count);
}
