/**
 * Code Quality Question Generator - Generates contextual AI questions for code quality card bulb icon clicks
 *
 * Uses few-shot prompting to generate meaningful, data-driven questions
 * that reference actual metrics from the code quality cards.
 *
 * Updated: 2026-01-05 - Added timeout and retry logic (P1 Fix #5)
 */

import { generateQuestionWithRetry } from "./questionGenerationHelper";

// =============================================================================
// TYPES
// =============================================================================

export interface CodeQualityAppInfoData {
  application_name: string;
  application_owner?: string;
  business_owner?: string;
  business_criticality?: string;
  data_classification?: string;
  install_status?: string;
  data_hosting?: string;
  // Correlated metrics for context
  critical_vulnerabilities?: number;
  high_defects?: number;
  code_coverage?: string;
  reliability_rating?: string;
}

export interface CodeQualityMetricsData {
  application_name: string;
  overall_quality_rating: string;
  critical_vulnerabilities: number;
  high_vulnerabilities: number;
  code_coverage: string;
  last_analysis?: string;
}

export interface CodeQualityTrendsData {
  application_name: string;
  sprint_data: Array<{
    sprint_end_date: string;
    blocker: number;
    critical: number;
    high: number;
    others: number;
  }>;
}

export interface CodeCoverageData {
  application_name: string;
  coverage_percent: string;
  target_percent: string;
  lines_of_code: number;
  badge_status: "good" | "warning" | "poor";
}

export interface CodeReliabilityData {
  application_name: string;
  reliability_rating: string;
  bugs_count: number;
  badge_status: "good" | "warning" | "poor";
}

export interface CodeMaintainabilityData {
  application_name: string;
  maintainability_rating: string;
  technical_debt: string;
  code_smells: number;
  badge_status: "good" | "warning" | "poor";
}

export interface DuplicatedLinesData {
  application_name: string;
  duplication_percent: string;
  duplicated_lines: number;
  duplicated_blocks: number;
  badge_status: "good" | "warning" | "poor";
}

// =============================================================================
// FEW-SHOT PROMPTS
// =============================================================================

const CODE_QUALITY_APP_INFO_PROMPT = `You are an expert at generating specific, data-driven questions about application code quality.

IMPORTANT RULES:
1. Generate a question SPECIFIC to the application's criticality and current code quality state
2. Keep the question SHORT (max 25 words)
3. Focus on WHY - root cause analysis connecting business criticality to code quality issues
4. Use EXACT terminology: "reliability rating", "code coverage", "critical vulnerabilities", "high vulnerabilities"

## Generate a SPECIFIC question based on the data:

If CRITICAL criticality + poor reliability/coverage: Ask WHY a critical app has quality issues
If CRITICAL criticality + good quality: Ask HOW to maintain quality for this critical app
If has critical/high vulnerabilities: Ask WHY vulnerabilities exist and what's blocking resolution
If low coverage: Ask WHY coverage is below target for this application

## Examples of GOOD specific questions:
- "Why does this business-critical application have a poor reliability rating?"
- "What's causing critical vulnerabilities to persist in this high-priority application?"
- "How is this critical application maintaining excellent code quality - what practices work?"

## BAD questions (too generic):
- "How can we improve code quality?" (not specific to the data)

Generate ONE specific question based on the application data below.
`;

const CODE_QUALITY_METRICS_PROMPT = `You are an expert at generating specific, data-driven questions about code quality metrics.

IMPORTANT RULES:
1. Generate a question SPECIFIC to the actual metrics in the data below
2. Keep the question SHORT (max 25 words)
3. Focus on WHY - root cause analysis for the specific quality state
4. Use EXACT terminology: "quality rating", "critical vulnerabilities", "high vulnerabilities", "code coverage"

## Generate a SPECIFIC question based on the data pattern:

If critical_vulnerabilities > 0: Ask WHY critical vulnerabilities exist and what's blocking their resolution
If high_vulnerabilities > critical: Ask WHY high vulnerabilities are dominating
If quality_rating is poor (C/D/E): Ask WHY the quality rating is poor
If coverage is below 80%: Ask WHY code coverage is below acceptable levels
If all metrics are good: Ask HOW to sustain this quality level

## Examples of GOOD specific questions:
- "Why do critical vulnerabilities persist in this codebase and what's blocking their resolution?"
- "What's causing the quality rating to remain at this level despite ongoing efforts?"
- "Why is code coverage below target and which modules need more tests?"

## BAD questions (too generic):
- "How can we improve quality?" (not specific to actual metrics)

Generate ONE specific question based on the metrics data below.
`;

const CODE_QUALITY_TRENDS_PROMPT = `You are an expert at generating specific, data-driven questions about code quality trends across sprints.

IMPORTANT RULES:
1. Generate a question SPECIFIC to the trend data - reference specific sprint dates when there are anomalies
2. Keep the question SHORT (max 30 words)
3. Focus on WHY - root cause analysis for the specific pattern observed
4. Use EXACT terminology: "blocker", "critical", "high", "sprint"

## Generate a SPECIFIC question based on the pattern:

CRITICAL: If there's a SPIKE in a specific sprint, ask WHY that sprint had a spike (reference the date)
CRITICAL: If there's a DROP in a specific sprint, ask WHAT caused the improvement (reference the date)
If blocker/critical trending up: Ask WHY blocker/critical issues are increasing
If overall trend is improving: Ask HOW to sustain/accelerate the improvement
If trend is flat/stagnant: Ask WHY quality isn't improving despite efforts

## Examples of GOOD specific questions (reference actual sprint dates):
- "Why did blocker issues spike during the week of [date] compared to previous sprints?"
- "What caused the significant reduction in critical issues around [date]?"
- "Why hasn't the blocker/critical count decreased from [start date] to [end date]?"

## BAD questions (too generic):
- "Why is the trend this way?" (doesn't reference specific sprints)
- "How can we improve?" (doesn't identify the specific pattern)

Generate ONE specific question that references actual sprint dates or specific patterns from the data.
`;

const CODE_COVERAGE_PROMPT = `You are an expert at generating crisp, actionable questions about code coverage.

IMPORTANT RULES:
1. DO NOT repeat any numbers - the user can already see them on the card
2. Keep the question SHORT (max 20 words)
3. Focus on ONE of these two categories:
   - WHY: Root cause analysis (why is coverage at this level?)
   - HOW: Improvement strategy (how can we improve coverage?)

## Examples of GOOD questions (notice: NO numbers, very crisp):

WHY-focused questions:
- "Why is code coverage not meeting target levels?"
- "What's preventing coverage from improving?"

HOW-focused questions:
- "How should we prioritize coverage improvements for maximum impact?"
- "What testing strategy would increase coverage most efficiently?"

## BAD questions (DO NOT generate like these - they repeat numbers):
- "We need 6.5% more coverage across 45K lines..." (repeats numbers)
- "We're 7% above target at 92% coverage..." (repeats numbers)

Now generate ONE crisp question (max 20 words). Choose WHY or HOW based on relevance.
`;

const CODE_RELIABILITY_PROMPT = `You are an expert at generating crisp, actionable questions about code reliability.

IMPORTANT RULES:
1. DO NOT repeat any numbers - the user can already see them on the card
2. Keep the question SHORT (max 20 words)
3. Focus on ONE of these two categories:
   - WHY: Root cause analysis (why is reliability at this level?)
   - HOW: Improvement strategy (how can we improve reliability?)

## Examples of GOOD questions (notice: NO numbers, very crisp):

WHY-focused questions:
- "Why are bugs accumulating and affecting reliability?"
- "What's causing reliability issues in the codebase?"

HOW-focused questions:
- "How can we improve reliability rating to the next level?"
- "What's the best strategy to reduce bugs and improve reliability?"

## BAD questions (DO NOT generate like these - they repeat numbers):
- "Reliability is excellent at 'A' with only 3 bugs..." (repeats numbers)
- "With 45 bugs and a C reliability rating..." (repeats numbers)

Now generate ONE crisp question (max 20 words). Choose WHY or HOW based on relevance.
`;

const CODE_MAINTAINABILITY_PROMPT = `You are an expert at generating crisp, actionable questions about code maintainability.

IMPORTANT RULES:
1. DO NOT repeat any numbers - the user can already see them on the card
2. Keep the question SHORT (max 20 words)
3. Focus on ONE of these two categories:
   - WHY: Root cause analysis (why is maintainability at this level?)
   - HOW: Improvement strategy (how can we reduce technical debt?)

## Examples of GOOD questions (notice: NO numbers, very crisp):

WHY-focused questions:
- "Why is technical debt accumulating in the codebase?"
- "What's causing code smells to increase?"

HOW-focused questions:
- "How should we prioritize refactoring to reduce technical debt?"
- "What's the best strategy to improve maintainability rating?"

## BAD questions (DO NOT generate like these - they repeat numbers):
- "Code smells increased to 342 with 5+ days of debt..." (repeats numbers)
- "We have 15+ days of technical debt and 1250 code smells..." (repeats numbers)

Now generate ONE crisp question (max 20 words). Choose WHY or HOW based on relevance.
`;

const DUPLICATED_LINES_PROMPT = `You are an expert at generating crisp, actionable questions about code duplication.

IMPORTANT RULES:
1. DO NOT repeat any numbers - the user can already see them on the card
2. Keep the question SHORT (max 20 words)
3. Focus on ONE of these two categories:
   - WHY: Root cause analysis (why is there duplication?)
   - HOW: Improvement strategy (how can we reduce duplication?)

## Examples of GOOD questions (notice: NO numbers, very crisp):

WHY-focused questions:
- "Why is code duplication increasing in the codebase?"
- "What's causing developers to duplicate code instead of reusing?"

HOW-focused questions:
- "How should we prioritize refactoring duplicated code?"
- "What's the best strategy to prevent future code duplication?"

## BAD questions (DO NOT generate like these - they repeat numbers):
- "Duplication is good at 3.2%..." (repeats numbers)
- "With 12.5% duplication across 8500 lines..." (repeats numbers)

Now generate ONE crisp question (max 20 words). Choose WHY or HOW based on relevance.
`;

// =============================================================================
// FALLBACK TEMPLATES (when LLM fails) - Crisp WHY/HOW style
// =============================================================================

function getAppInfoFallbackQuestion(_data: CodeQualityAppInfoData): string {
  return `How should we prioritize code quality investments for this application?`;
}

function getMetricsFallbackQuestion(data: CodeQualityMetricsData): string {
  if (data.critical_vulnerabilities > 0) {
    return `Why are critical vulnerabilities not being resolved faster?`;
  }
  return `How can we improve code quality rating further?`;
}

function getTrendsFallbackQuestion(_data: CodeQualityTrendsData): string {
  return `What's causing the quality trend and how can we improve it?`;
}

function getCoverageFallbackQuestion(data: CodeCoverageData): string {
  const coverageNum = parseFloat(data.coverage_percent);
  const targetNum = parseFloat(data.target_percent);

  if (coverageNum < targetNum) {
    return `Why is code coverage below target and how can we improve it?`;
  }
  return `How can we maintain this coverage level efficiently?`;
}

function getReliabilityFallbackQuestion(data: CodeReliabilityData): string {
  // Handle "Unknown" rating case - don't reference it
  if (!data.reliability_rating || data.reliability_rating === "Unknown" || data.reliability_rating.trim() === "") {
    return `How can we establish and track reliability metrics for this application?`;
  }
  if (data.reliability_rating === "A") {
    return `How can we maintain this excellent reliability level?`;
  }
  return `How can we improve reliability rating to the next level?`;
}

function getMaintainabilityFallbackQuestion(data: CodeMaintainabilityData): string {
  if (data.maintainability_rating === "A") {
    return `How can we sustain this excellent maintainability level?`;
  }
  return `How should we prioritize refactoring to reduce technical debt?`;
}

function getDuplicatedLinesFallbackQuestion(data: DuplicatedLinesData): string {
  const dupPercent = parseFloat(data.duplication_percent);

  if (dupPercent < 5) {
    return `How can we prevent code duplication from increasing?`;
  }
  return `How should we prioritize refactoring duplicated code?`;
}

// =============================================================================
// QUESTION GENERATORS
// =============================================================================

export async function generateCodeQualityAppInfoQuestion(
  data: CodeQualityAppInfoData
): Promise<string> {
  const prompt = CODE_QUALITY_APP_INFO_PROMPT + JSON.stringify(data);

  const result = await generateQuestionWithRetry({
    prompt,
    maxTokens: 100,
    temperature: 0.7,
    timeoutMs: 20000,
    fallbackQuestion: getAppInfoFallbackQuestion(data),
    contextLabel: 'CodeQualityAppInfo',
  });

  const question = result?.trim();
  if (question && question.length > 10 && question.length < 200) {
    return question;
  }

  return getAppInfoFallbackQuestion(data);
}

export async function generateCodeQualityMetricsQuestion(
  data: CodeQualityMetricsData
): Promise<string> {
  const prompt = CODE_QUALITY_METRICS_PROMPT + JSON.stringify(data);

  const result = await generateQuestionWithRetry({
    prompt,
    maxTokens: 100,
    temperature: 0.7,
    timeoutMs: 20000,
    fallbackQuestion: getMetricsFallbackQuestion(data),
    contextLabel: 'CodeQualityMetrics',
  });

  const question = result?.trim();
  if (question && question.length > 10 && question.length < 200) {
    return question;
  }

  return getMetricsFallbackQuestion(data);
}

export async function generateCodeQualityTrendsQuestion(
  data: CodeQualityTrendsData
): Promise<string> {
  const prompt = CODE_QUALITY_TRENDS_PROMPT + JSON.stringify({
    application_name: data.application_name,
    sprints: data.sprint_data.slice(-6), // Last 6 sprints for context
  });

  const result = await generateQuestionWithRetry({
    prompt,
    maxTokens: 100,
    temperature: 0.7,
    timeoutMs: 20000,
    fallbackQuestion: getTrendsFallbackQuestion(data),
    contextLabel: 'CodeQualityTrends',
  });

  const question = result?.trim();
  if (question && question.length > 10 && question.length < 200) {
    return question;
  }

  return getTrendsFallbackQuestion(data);
}

export async function generateCodeCoverageQuestion(
  data: CodeCoverageData
): Promise<string> {
  const prompt = CODE_COVERAGE_PROMPT + JSON.stringify(data);

  const result = await generateQuestionWithRetry({
    prompt,
    maxTokens: 100,
    temperature: 0.7,
    timeoutMs: 20000,
    fallbackQuestion: getCoverageFallbackQuestion(data),
    contextLabel: 'CodeCoverage',
  });

  const question = result?.trim();
  if (question && question.length > 10 && question.length < 200) {
    return question;
  }

  return getCoverageFallbackQuestion(data);
}

export async function generateCodeReliabilityQuestion(
  data: CodeReliabilityData
): Promise<string> {
  const prompt = CODE_RELIABILITY_PROMPT + JSON.stringify(data);

  const result = await generateQuestionWithRetry({
    prompt,
    maxTokens: 100,
    temperature: 0.7,
    timeoutMs: 20000,
    fallbackQuestion: getReliabilityFallbackQuestion(data),
    contextLabel: 'CodeReliability',
  });

  const question = result?.trim();
  if (question && question.length > 10 && question.length < 200) {
    return question;
  }

  return getReliabilityFallbackQuestion(data);
}

export async function generateCodeMaintainabilityQuestion(
  data: CodeMaintainabilityData
): Promise<string> {
  const prompt = CODE_MAINTAINABILITY_PROMPT + JSON.stringify(data);

  const result = await generateQuestionWithRetry({
    prompt,
    maxTokens: 100,
    temperature: 0.7,
    timeoutMs: 20000,
    fallbackQuestion: getMaintainabilityFallbackQuestion(data),
    contextLabel: 'CodeMaintainability',
  });

  const question = result?.trim();
  if (question && question.length > 10 && question.length < 200) {
    return question;
  }

  return getMaintainabilityFallbackQuestion(data);
}

export async function generateDuplicatedLinesQuestion(
  data: DuplicatedLinesData
): Promise<string> {
  const prompt = DUPLICATED_LINES_PROMPT + JSON.stringify(data);

  const result = await generateQuestionWithRetry({
    prompt,
    maxTokens: 100,
    temperature: 0.7,
    timeoutMs: 20000,
    fallbackQuestion: getDuplicatedLinesFallbackQuestion(data),
    contextLabel: 'DuplicatedLines',
  });

  const question = result?.trim();
  if (question && question.length > 10 && question.length < 200) {
    return question;
  }

  return getDuplicatedLinesFallbackQuestion(data);
}

// =============================================================================
// DATA-DRIVEN CARD-SPECIFIC QUESTION GENERATORS (LLM-GENERATED)
// =============================================================================

/**
 * Extended code quality data for metrics card questions
 */
export interface CodeQualityMetricsExtendedData {
  application_name: string;
  overall_quality_rating: string;
  critical_vulnerabilities: number;
  high_vulnerabilities: number;
  blocker_defects?: number;
  code_coverage: string;
  reliability_rating?: string;
  maintainability_rating?: string;
  technical_debt?: string;
  code_smells?: number;
  duplicated_lines_percent?: string;
  last_analysis?: string;
}

/**
 * Extended trends data for chart questions
 */
export interface CodeQualityTrendsExtendedData extends CodeQualityTrendsData {
  backlog_trend?: "growing" | "reducing" | "stable";
  overall_change_pct?: number;
  spike_sprint?: string;
  drop_sprint?: string;
}

/**
 * Suggested questions result with card-specific questions
 * Covers all 6 Code Quality cards (excluding Application Info)
 */
export interface CodeQualityCardSuggestedQuestions {
  code_quality_metrics: string[];      // Main metrics card
  code_quality_chart: string[];        // Trends/chart card
  code_coverage: string[];             // Coverage card
  code_reliability: string[];          // Reliability card
  code_maintainability: string[];      // Maintainability card
  code_duplication: string[];          // Duplicated lines card
}

const CODE_QUALITY_METRICS_CARD_QUESTIONS_PROMPT = `You are an expert at generating specific, data-driven questions about code quality metrics.

CRITICAL RULES:
1. Generate EXACTLY 3 questions that reference the ACTUAL NUMBERS from the data below
2. Each question should be SHORT (max 20 words)
3. Questions MUST include specific data values (e.g., "the 5 critical defects", "45% code coverage")
4. Focus on WHY patterns exist and HOW to improve/maintain them
5. Use EXACT terminology: "quality rating", "critical vulnerabilities", "high vulnerabilities", "code coverage"
6. IMPORTANT: ONLY ask about the metrics shown below - do NOT mention technical debt, code smells, reliability rating, or maintainability (those belong to separate cards)

## Card Data for {{application_name}}:
- Quality Rating: {{overall_quality_rating}}
- Critical Vulnerabilities: {{critical_vulnerabilities}}
- High Vulnerabilities: {{high_vulnerabilities}}
- Code Coverage: {{code_coverage}}
{{additional_context}}

## Question Types (generate based on data patterns):
- If critical > 0: "How can we remediate the X critical vulnerabilities in the codebase?"
- If high > 0: "What's blocking resolution of the X high vulnerabilities?"
- If coverage < 80%: "Why is code coverage at X% below our target?"
- If quality rating is A and vulnerabilities are 0: "What practices are maintaining this excellent quality rating?"
- If quality rating is A with high coverage: "How can we sustain this quality level as the codebase grows?"
- If quality is good (A rating, 0 vulnerabilities, >90% coverage): "What best practices keep code quality at this level?"

Return ONLY a JSON array of 3 question strings, nothing else:
["Question 1?", "Question 2?", "Question 3?"]`;

const CODE_QUALITY_CHART_CARD_QUESTIONS_PROMPT = `You are an expert at generating specific, data-driven questions about code quality trends across sprints.

CRITICAL RULES:
1. Generate EXACTLY 3 questions that reference SPECIFIC sprint dates and numbers from the data
2. Each question should be SHORT (max 25 words)
3. Questions MUST reference actual sprint dates and data values (e.g., "week of Jan 15", "30% increase")
4. Focus on WHY trends/spikes/drops occurred and HOW to improve
5. Use terminology: "blocker", "critical", "high severity", "sprint", "trend"

## Application: {{application_name}}

## Sprint-by-Sprint Data:
{{sprint_data}}

## Trend Summary:
{{trend_summary}}

## Question Types (generate based on data patterns):
- If spike detected: "Why did {{spike_sprint}} see a spike in critical issues?"
- If drop detected: "What caused the improvement in {{drop_sprint}}?"
- If growing trend: "Why has the defect count grown X% from {{first}} to {{last}}?"
- If reducing trend: "How did the team achieve X% reduction?"
- If consistently high: "Why are blocker/critical issues persistently high?"
- If consistently low: "What practices keep quality issues consistently low?"

Return ONLY a JSON array of 3 question strings, nothing else:
["Question 1?", "Question 2?", "Question 3?"]`;

/**
 * Generate LLM-based data-driven suggested questions for Code Quality Metrics card
 *
 * IMPORTANT: This function should ONLY use data that is actually displayed on the
 * Code Quality Metrics card (quality rating, critical/high defects, code coverage).
 * Technical debt, code smells, etc. belong to OTHER cards and should NOT influence
 * the question generated for this card.
 */
export async function generateCodeQualityMetricsCardQuestions(
  data: CodeQualityMetricsExtendedData
): Promise<string[]> {
  // NOTE: We intentionally do NOT include additional context like technical_debt,
  // code_smells, maintainability_rating, etc. because those metrics are displayed
  // on separate cards (Code Maintainability, Code Reliability, etc.) and should
  // have their OWN card-specific questions.
  //
  // The Code Quality Metrics card only shows:
  // - Overall Quality Rating
  // - Critical/Blocker Defects
  // - High Severity Defects
  // - Code Coverage
  // - Last Analysis date
  const additionalContext = ''; // Keep empty - only use card-visible data

  const prompt = CODE_QUALITY_METRICS_CARD_QUESTIONS_PROMPT
    .replace("{{application_name}}", data.application_name || "Unknown")
    .replace("{{overall_quality_rating}}", data.overall_quality_rating || "Unknown")
    .replace("{{critical_vulnerabilities}}", String(data.critical_vulnerabilities || 0))
    .replace("{{high_vulnerabilities}}", String(data.high_vulnerabilities || 0))
    .replace("{{code_coverage}}", data.code_coverage || "Unknown")
    .replace("{{additional_context}}", additionalContext);

  try {
    const result = await generateQuestionWithRetry({
      prompt,
      maxTokens: 200,
      temperature: 0.7,
      timeoutMs: 15000,
      fallbackQuestion: null,
      contextLabel: 'CodeQualityMetricsCardQuestions',
    });

    if (result) {
      const jsonMatch = result.match(/\[[\s\S]*\]/);
      if (jsonMatch) {
        const questions = JSON.parse(jsonMatch[0]) as string[];
        if (Array.isArray(questions) && questions.length > 0) {
          console.log(`[CodeQualityMetricsCardQuestions] LLM generated ${questions.length} questions`);
          return questions.slice(0, 3);
        }
      }
    }
  } catch (error: any) {
    console.error(`[CodeQualityMetricsCardQuestions] LLM failed: ${error.message}`);
  }

  return generateCodeQualityMetricsCardQuestionsFallback(data);
}

function generateCodeQualityMetricsCardQuestionsFallback(data: CodeQualityMetricsExtendedData): string[] {
  const questions: string[] = [];
  const coverageNum = parseFloat(data.code_coverage || "0");
  const isExcellent = data.overall_quality_rating === 'A' &&
    data.critical_vulnerabilities === 0 &&
    data.high_vulnerabilities === 0 &&
    coverageNum >= 80;

  // If all metrics are excellent, generate positive/maintenance-focused questions
  if (isExcellent) {
    questions.push(`What practices are maintaining this excellent ${data.overall_quality_rating} quality rating?`);
    questions.push(`How can we sustain ${data.code_coverage} code coverage as the codebase grows?`);
    questions.push(`What can other teams learn from this codebase's quality practices?`);
    return questions;
  }

  // Otherwise, focus on areas for improvement
  if (data.critical_vulnerabilities > 0) {
    questions.push(`How can we remediate the ${data.critical_vulnerabilities} critical vulnerabilit${data.critical_vulnerabilities > 1 ? 'ies' : 'y'} in the codebase?`);
  }
  if (data.high_vulnerabilities > 0 && questions.length < 3) {
    questions.push(`What's blocking resolution of the ${data.high_vulnerabilities} high vulnerabilit${data.high_vulnerabilities > 1 ? 'ies' : 'y'}?`);
  }
  if (coverageNum < 80 && questions.length < 3) {
    questions.push(`Why is code coverage at ${data.code_coverage} below our target?`);
  }
  if (questions.length === 0) {
    // Good metrics but not all excellent - ask about maintaining quality
    questions.push(`What practices are keeping the quality rating at ${data.overall_quality_rating}?`);
  }

  return questions.slice(0, 3);
}

/**
 * Generate LLM-based data-driven suggested questions for Code Quality Chart card
 */
export async function generateCodeQualityChartCardQuestions(
  data: CodeQualityTrendsExtendedData
): Promise<string[]> {
  if (!data.sprint_data || data.sprint_data.length === 0) {
    return ["What strategies can improve code quality trends?"];
  }

  const sprintAnalysis = data.sprint_data.map(sprint => {
    const total = sprint.blocker + sprint.critical + sprint.high + sprint.others;
    return {
      date: sprint.sprint_end_date,
      total,
      blocker: sprint.blocker,
      critical: sprint.critical,
      high: sprint.high,
    };
  });

  const sprintDataStr = sprintAnalysis.map(s =>
    `${s.date}: Total=${s.total} (Blocker=${s.blocker}, Critical=${s.critical}, High=${s.high})`
  ).join('\n');

  const firstSprint = sprintAnalysis[0];
  const lastSprint = sprintAnalysis[sprintAnalysis.length - 1];
  let trendSummary = '';

  if (firstSprint && lastSprint) {
    const change = lastSprint.total - firstSprint.total;
    const changePercent = firstSprint.total > 0 ? Math.round((change / firstSprint.total) * 100) : 0;

    if (change > 0) {
      trendSummary = `Trend: GROWING - Issues increased from ${firstSprint.total} to ${lastSprint.total} (+${changePercent}%)`;
    } else if (change < 0) {
      trendSummary = `Trend: REDUCING - Issues decreased from ${firstSprint.total} to ${lastSprint.total} (${changePercent}%)`;
    } else {
      trendSummary = `Trend: STABLE - Issues unchanged at ${lastSprint.total}`;
    }

    for (let i = 1; i < sprintAnalysis.length; i++) {
      const prev = sprintAnalysis[i - 1];
      const curr = sprintAnalysis[i];
      if (prev && curr && prev.total > 0 && curr.total > prev.total * 1.3) {
        trendSummary += `\nSpike detected in ${curr.date}: +${Math.round((curr.total - prev.total) / prev.total * 100)}%`;
        break;
      }
    }
  }

  const prompt = CODE_QUALITY_CHART_CARD_QUESTIONS_PROMPT
    .replace("{{application_name}}", data.application_name || "Unknown")
    .replace("{{sprint_data}}", sprintDataStr)
    .replace("{{trend_summary}}", trendSummary)
    .replace("{{first}}", firstSprint?.date || "")
    .replace("{{last}}", lastSprint?.date || "");

  try {
    const result = await generateQuestionWithRetry({
      prompt,
      maxTokens: 250,
      temperature: 0.7,
      timeoutMs: 15000,
      fallbackQuestion: null,
      contextLabel: 'CodeQualityChartCardQuestions',
    });

    if (result) {
      const jsonMatch = result.match(/\[[\s\S]*\]/);
      if (jsonMatch) {
        const questions = JSON.parse(jsonMatch[0]) as string[];
        if (Array.isArray(questions) && questions.length > 0) {
          console.log(`[CodeQualityChartCardQuestions] LLM generated ${questions.length} questions`);
          return questions.slice(0, 3);
        }
      }
    }
  } catch (error: any) {
    console.error(`[CodeQualityChartCardQuestions] LLM failed: ${error.message}`);
  }

  return generateCodeQualityChartCardQuestionsFallback(data, sprintAnalysis);
}

function generateCodeQualityChartCardQuestionsFallback(
  data: CodeQualityTrendsExtendedData,
  sprintAnalysis: { date: string; total: number }[]
): string[] {
  const questions: string[] = [];

  if (sprintAnalysis.length >= 2) {
    const firstSprint = sprintAnalysis[0];
    const lastSprint = sprintAnalysis[sprintAnalysis.length - 1];
    if (firstSprint && lastSprint) {
      const change = lastSprint.total - firstSprint.total;
      if (change > 0) {
        questions.push(`Why have code quality issues grown from ${firstSprint.total} to ${lastSprint.total}?`);
      } else if (change < 0) {
        questions.push(`How did the team reduce quality issues from ${firstSprint.total} to ${lastSprint.total}?`);
      }
    }
  }

  if (questions.length === 0) {
    questions.push(`What's causing the code quality trend for ${data.application_name}?`);
  }

  return questions.slice(0, 3);
}

/**
 * Generate all LLM-based suggested questions for all 6 code quality cards
 * (excluding Application Info card)
 */
export async function generateAllCodeQualityCardQuestions(
  metricsData: CodeQualityMetricsExtendedData,
  trendsData?: CodeQualityTrendsExtendedData,
  coverageData?: CodeCoverageData,
  reliabilityData?: CodeReliabilityData,
  maintainabilityData?: CodeMaintainabilityData,
  duplicationData?: DuplicatedLinesData
): Promise<CodeQualityCardSuggestedQuestions> {
  // Generate questions for all 6 cards in parallel
  const [
    metricsQuestions,
    chartQuestions,
    coverageQuestions,
    reliabilityQuestions,
    maintainabilityQuestions,
    duplicationQuestions,
  ] = await Promise.all([
    // 1. Code Quality Metrics card
    generateCodeQualityMetricsCardQuestions(metricsData),
    // 2. Code Quality Chart/Trends card
    trendsData
      ? generateCodeQualityChartCardQuestions(trendsData)
      : Promise.resolve(["What strategies can improve code quality trends?"]),
    // 3. Code Coverage card
    coverageData
      ? generateCodeCoverageCardQuestions(coverageData)
      : Promise.resolve(["How can we improve code coverage?"]),
    // 4. Code Reliability card
    reliabilityData
      ? generateCodeReliabilityCardQuestions(reliabilityData)
      : Promise.resolve(["How can we improve code reliability?"]),
    // 5. Code Maintainability card
    maintainabilityData
      ? generateCodeMaintainabilityCardQuestions(maintainabilityData)
      : Promise.resolve(["How can we reduce technical debt?"]),
    // 6. Duplicated Lines card
    duplicationData
      ? generateCodeDuplicationCardQuestions(duplicationData)
      : Promise.resolve(["How can we reduce code duplication?"]),
  ]);

  return {
    code_quality_metrics: metricsQuestions,
    code_quality_chart: chartQuestions,
    code_coverage: coverageQuestions,
    code_reliability: reliabilityQuestions,
    code_maintainability: maintainabilityQuestions,
    code_duplication: duplicationQuestions,
  };
}

// =============================================================================
// CARD-SPECIFIC QUESTION GENERATORS (3 questions per card)
// =============================================================================

/**
 * Generate 3 data-driven questions for Code Coverage card
 */
async function generateCodeCoverageCardQuestions(data: CodeCoverageData): Promise<string[]> {
  const coverageNum = parseFloat(data.coverage_percent);
  const targetNum = parseFloat(data.target_percent);
  const gap = targetNum - coverageNum;

  const prompt = `You are an expert at generating specific, data-driven questions about code coverage.

CRITICAL RULES:
1. Generate EXACTLY 3 questions that reference the ACTUAL NUMBERS from the data
2. Each question should be SHORT (max 20 words)
3. DO NOT just repeat numbers - ask insightful WHY/HOW questions
4. Focus on actionable improvements

## Card Data:
- Application: ${data.application_name}
- Current Coverage: ${data.coverage_percent}
- Target Coverage: ${data.target_percent}
- Lines of Code: ${data.lines_of_code}
- Status: ${data.badge_status}
${gap > 0 ? `- Gap to Target: ${gap.toFixed(1)}%` : '- Coverage EXCEEDS target'}

Return ONLY a JSON array of 3 question strings:
["Question 1?", "Question 2?", "Question 3?"]`;

  try {
    const result = await generateQuestionWithRetry({
      prompt,
      maxTokens: 200,
      temperature: 0.7,
      timeoutMs: 15000,
      fallbackQuestion: null,
      contextLabel: 'CodeCoverageCardQuestions',
    });

    if (result) {
      const jsonMatch = result.match(/\[[\s\S]*\]/);
      if (jsonMatch) {
        const questions = JSON.parse(jsonMatch[0]) as string[];
        if (Array.isArray(questions) && questions.length > 0) {
          return questions.slice(0, 3);
        }
      }
    }
  } catch (error: any) {
    console.error(`[CodeCoverageCardQuestions] LLM failed: ${error.message}`);
  }

  // Fallback questions
  const questions: string[] = [];
  if (coverageNum < targetNum) {
    questions.push(`Why is code coverage at ${data.coverage_percent} below the ${data.target_percent} target?`);
    questions.push(`Which modules have the lowest coverage and need more tests?`);
    questions.push(`How can we close the ${gap.toFixed(1)}% coverage gap efficiently?`);
  } else {
    questions.push(`How can we maintain coverage above ${data.target_percent} target?`);
    questions.push(`Are there critical paths that need additional test coverage?`);
    questions.push(`What testing practices are keeping coverage high?`);
  }
  return questions.slice(0, 3);
}

/**
 * Generate 3 data-driven questions for Code Reliability card
 */
async function generateCodeReliabilityCardQuestions(data: CodeReliabilityData): Promise<string[]> {
  // Determine question focus based on actual data
  const hasNoBugs = data.bugs_count === 0;
  const isGoodStatus = data.badge_status === 'good' || data.reliability_rating === 'A';
  // Check if reliability rating is valid (not "Unknown" or empty)
  const hasValidRating = data.reliability_rating &&
    data.reliability_rating !== 'Unknown' &&
    data.reliability_rating.trim() !== '';

  // Determine the rating display text
  const ratingDisplay = hasValidRating ? data.reliability_rating : 'current';

  const prompt = `You are an expert at generating specific, data-driven questions about code reliability.

CRITICAL RULES:
1. Generate EXACTLY 3 questions that reference the ACTUAL DATA below
2. Each question should be SHORT (max 20 words)
3. IMPORTANT: Only mention bugs if bugs_count > 0. If bugs_count is 0, focus on maintaining quality.
4. IMPORTANT: Only use "poor" status in questions if Status is actually "poor". Do NOT invent status values.
5. IMPORTANT: If Reliability Rating is "Unknown" or unavailable, do NOT mention the rating - focus on bugs count, general reliability practices, or establishing metrics.
6. Match questions to the actual data state:
   - If rating is "Unknown": Ask about establishing reliability metrics, improving monitoring, or focus on bugs
   - If bugs_count=0: Ask about maintaining reliability, preventing future bugs
   - If bugs_count>0: Ask about root causes, remediation, and improvement

## Card Data:
- Application: ${data.application_name}
- Reliability Rating: ${data.reliability_rating}${!hasValidRating ? ' (NOT AVAILABLE - do not reference this in questions)' : ''}
- Bugs Count: ${data.bugs_count}
- Status: ${data.badge_status}

## Question Types (generate based on ACTUAL data above):
${!hasValidRating ? `
- "How can we establish reliability metrics for this application?"
- "What monitoring should we implement to track reliability?"
${data.bugs_count > 0 ? `- "What's causing the ${data.bugs_count} bugs in the codebase?"` : `- "What practices ensure continued reliability?"`}
` : hasNoBugs || isGoodStatus ? `
- "What practices maintain this ${ratingDisplay} reliability rating?"
- "How can we prevent bugs from being introduced?"
- "What proactive measures ensure continued reliability?"
` : `
- "What's causing the ${data.bugs_count} bugs affecting reliability?"
- "How can we improve the ${ratingDisplay} reliability rating?"
- "Which components need reliability improvements?"
`}

Return ONLY a JSON array of 3 question strings:
["Question 1?", "Question 2?", "Question 3?"]`;

  try {
    const result = await generateQuestionWithRetry({
      prompt,
      maxTokens: 200,
      temperature: 0.7,
      timeoutMs: 15000,
      fallbackQuestion: null,
      contextLabel: 'CodeReliabilityCardQuestions',
    });

    if (result) {
      const jsonMatch = result.match(/\[[\s\S]*\]/);
      if (jsonMatch) {
        const questions = JSON.parse(jsonMatch[0]) as string[];
        if (Array.isArray(questions) && questions.length > 0) {
          return questions.slice(0, 3);
        }
      }
    }
  } catch (error: any) {
    console.error(`[CodeReliabilityCardQuestions] LLM failed: ${error.message}`);
  }

  // Fallback questions - handle "Unknown" rating case
  const questions: string[] = [];
  // Re-check validity for fallback (hasValidRating is already in scope from above)

  if (!hasValidRating) {
    // Rating is "Unknown" - don't reference it, focus on general reliability
    if (data.bugs_count > 0) {
      questions.push(`What's causing the ${data.bugs_count} bugs in the codebase?`);
      questions.push(`Which components have the most reliability issues?`);
      questions.push(`How can we establish reliability metrics for this application?`);
    } else {
      questions.push(`How can we establish reliability metrics for this application?`);
      questions.push(`What monitoring should we implement to track reliability?`);
      questions.push(`What practices ensure continued reliability?`);
    }
  } else if (data.bugs_count > 0) {
    questions.push(`What's causing the ${data.bugs_count} bugs affecting reliability?`);
    questions.push(`Which components have the most reliability issues?`);
    questions.push(`How can we improve the ${data.reliability_rating} reliability rating?`);
  } else {
    questions.push(`What practices maintain the ${data.reliability_rating} reliability rating?`);
    questions.push(`How can we prevent bugs from being introduced?`);
    questions.push(`Are there potential reliability risks we should monitor?`);
  }
  return questions.slice(0, 3);
}

/**
 * Generate 3 data-driven questions for Code Maintainability card
 */
async function generateCodeMaintainabilityCardQuestions(data: CodeMaintainabilityData): Promise<string[]> {
  const prompt = `You are an expert at generating specific, data-driven questions about code maintainability.

CRITICAL RULES:
1. Generate EXACTLY 3 questions that reference the ACTUAL DATA
2. Each question should be SHORT (max 20 words)
3. Focus on WHY technical debt exists and HOW to reduce it

## Card Data:
- Application: ${data.application_name}
- Maintainability Rating: ${data.maintainability_rating}
- Technical Debt: ${data.technical_debt}
- Code Smells: ${data.code_smells}
- Status: ${data.badge_status}

Return ONLY a JSON array of 3 question strings:
["Question 1?", "Question 2?", "Question 3?"]`;

  try {
    const result = await generateQuestionWithRetry({
      prompt,
      maxTokens: 200,
      temperature: 0.7,
      timeoutMs: 15000,
      fallbackQuestion: null,
      contextLabel: 'CodeMaintainabilityCardQuestions',
    });

    if (result) {
      const jsonMatch = result.match(/\[[\s\S]*\]/);
      if (jsonMatch) {
        const questions = JSON.parse(jsonMatch[0]) as string[];
        if (Array.isArray(questions) && questions.length > 0) {
          return questions.slice(0, 3);
        }
      }
    }
  } catch (error: any) {
    console.error(`[CodeMaintainabilityCardQuestions] LLM failed: ${error.message}`);
  }

  // Fallback questions
  const questions: string[] = [];
  if (data.code_smells > 0) {
    questions.push(`How can we address the ${data.code_smells} code smells effectively?`);
    questions.push(`What's contributing to the ${data.technical_debt} of technical debt?`);
    questions.push(`Which refactoring efforts would most improve maintainability?`);
  } else {
    questions.push(`What practices maintain the ${data.maintainability_rating} maintainability rating?`);
    questions.push(`How can we prevent technical debt from accumulating?`);
    questions.push(`Are there areas at risk of becoming harder to maintain?`);
  }
  return questions.slice(0, 3);
}

/**
 * Generate 3 data-driven questions for Duplicated Lines card
 */
async function generateCodeDuplicationCardQuestions(data: DuplicatedLinesData): Promise<string[]> {
  const dupPercent = parseFloat(data.duplication_percent);

  const prompt = `You are an expert at generating specific, data-driven questions about code duplication.

CRITICAL RULES:
1. Generate EXACTLY 3 questions that reference the ACTUAL DATA
2. Each question should be SHORT (max 20 words)
3. Focus on WHY duplication exists and HOW to reduce it

## Card Data:
- Application: ${data.application_name}
- Duplication: ${data.duplication_percent}
- Duplicated Lines: ${data.duplicated_lines}
- Duplicated Blocks: ${data.duplicated_blocks}
- Status: ${data.badge_status}

Return ONLY a JSON array of 3 question strings:
["Question 1?", "Question 2?", "Question 3?"]`;

  try {
    const result = await generateQuestionWithRetry({
      prompt,
      maxTokens: 200,
      temperature: 0.7,
      timeoutMs: 15000,
      fallbackQuestion: null,
      contextLabel: 'CodeDuplicationCardQuestions',
    });

    if (result) {
      const jsonMatch = result.match(/\[[\s\S]*\]/);
      if (jsonMatch) {
        const questions = JSON.parse(jsonMatch[0]) as string[];
        if (Array.isArray(questions) && questions.length > 0) {
          return questions.slice(0, 3);
        }
      }
    }
  } catch (error: any) {
    console.error(`[CodeDuplicationCardQuestions] LLM failed: ${error.message}`);
  }

  // Fallback questions
  const questions: string[] = [];
  if (dupPercent > 5) {
    questions.push(`Why do we have ${data.duplicated_blocks} duplicated code blocks?`);
    questions.push(`Which modules have the most code duplication?`);
    questions.push(`How should we prioritize refactoring the ${data.duplicated_lines} duplicated lines?`);
  } else {
    questions.push(`What practices keep code duplication at ${data.duplication_percent}?`);
    questions.push(`How can we prevent new code duplication?`);
    questions.push(`Are there any duplication patterns we should address?`);
  }
  return questions.slice(0, 3);
}
