/**
 * Sprint Metrics Question Generation
 *
 * Generates contextual questions for sprint data cards based on live data.
 * Uses few-shot prompting to create meaningful, actionable questions.
 *
 * Updated: 2026-01-05 - Added timeout and retry logic (P1 Fix #5)
 */

import { generateQuestionWithRetry } from "./questionGenerationHelper";

// Type definitions for sprint data
export interface SprintTeamInfoData {
  applicationOwner: string;
  businessOwner: string;
  businessCriticality: string;
  currentSprint: string;
  teamLead: string;
  overallRanking: string;
  rank: number;
  totalTeams: number;
}

export interface SprintMetricsData {
  velocity: number;
  commitment: number;
  completedPct: number;
  velocityChangePoints: number;
  workDistribution: Array<{ label: string; points: number }>;
}

export interface SprintVelocityTrendData {
  sprints: Array<{ name: string; points: number }>;
  latestVelocity: number;
  previousVelocity: number;
  velocityChange: number;
  avgVelocity: number;
}

export interface SprintRankingData {
  rank: number;
  totalTeams: number;
  avgVelocity: number;
  avgCompletionPct: number;
}

export interface WorkDistributionData {
  distribution: Array<{ label: string; code: string; points: number }>;
  totalPoints: number;
  dominantCategory: string;
  dominantPct: number;
}

export interface CommitmentAccuracyData {
  completed: number;
  committed: number;
  completedPct: number;
  historicalAvgPct: number;
  trend: 'improving' | 'declining' | 'stable';
}

// ============================================================================
// Team Information Question Generator
// ============================================================================

const SPRINT_TEAM_INFO_PROMPT = `You are an expert at generating crisp, actionable questions about team performance.

IMPORTANT RULES:
1. DO NOT repeat any numbers - the user can already see them on the card
2. Keep the question SHORT (max 20 words)
3. Focus on ONE of these two categories:
   - WHY: Root cause analysis (why is the team at this ranking level?)
   - HOW: Improvement strategy (how can the team improve ranking?)

## Examples of GOOD questions (notice: NO numbers, very crisp):

WHY-focused questions:
- "Why is our team not in the top ranking and what's holding us back?"
- "What factors are preventing our team from reaching top performance?"

HOW-focused questions:
- "How can we improve our team ranking to reach the top performers?"
- "What specific changes would help us move up in the rankings?"

## BAD questions (DO NOT generate like these - they repeat numbers):
- "We're ranked #2 out of 5 teams. What changes..." (repeats numbers)
- "At rank #4, what practices from top teams..." (repeats numbers)

Now generate ONE crisp question (max 20 words). Choose WHY or HOW based on relevance.
`;

export async function generateSprintTeamInfoQuestion(data: SprintTeamInfoData): Promise<string> {
  const prompt = SPRINT_TEAM_INFO_PROMPT + JSON.stringify(data);

  const result = await generateQuestionWithRetry({
    prompt,
    maxTokens: 100,
    temperature: 0.7,
    timeoutMs: 20000,
    fallbackQuestion: getFallbackSprintTeamInfoQuestion(data),
    contextLabel: 'SprintTeamInfo',
  });

  const question = result?.trim().replace(/^["']|["']$/g, '');
  if (question && question.length > 10 && question.length < 200) {
    return question;
  }

  return getFallbackSprintTeamInfoQuestion(data);
}

function getFallbackSprintTeamInfoQuestion(data: SprintTeamInfoData): string {
  if (data.rank <= 2) {
    return `How can we maintain our top ranking and reach the number one spot?`;
  } else if (data.rank > data.totalTeams / 2) {
    return `What quick wins could improve our team ranking significantly?`;
  }
  return `How can our team improve to reach the top performers?`;
}

// ============================================================================
// Current Sprint Metrics Question Generator
// ============================================================================

const SPRINT_METRICS_PROMPT = `Generate ONE simple sprint performance question (max 15 words, NO numbers).

Focus on WHY (root cause) OR HOW (improve):

GOOD examples:
- "How can we improve sprint commitment accuracy for the next sprint?"
- "Why are we not meeting sprint targets and what blockers exist?"
- "Should we adjust our commitment approach based on recent trends?"
- "What practices could help us achieve higher completion rates?"

Application: {{application_name}}

Return ONLY the question:`;

export async function generateSprintMetricsQuestion(data: SprintMetricsData & { applicationName?: string }): Promise<string> {
  // Only pass non-numerical context to prevent LLM from including numbers
  const prompt = SPRINT_METRICS_PROMPT
    .replace("{{application_name}}", data.applicationName || "this application");

  const result = await generateQuestionWithRetry({
    prompt,
    maxTokens: 100,
    temperature: 0.7,
    timeoutMs: 20000,
    fallbackQuestion: getFallbackSprintMetricsQuestion(data),
    contextLabel: 'SprintMetrics',
  });

  const question = result?.trim().replace(/^["']|["']$/g, '');
  if (question && question.length > 10 && question.length < 200) {
    return question;
  }

  return getFallbackSprintMetricsQuestion(data);
}

function getFallbackSprintMetricsQuestion(data: SprintMetricsData): string {
  if (data.completedPct >= 95) {
    return `Should we increase commitment given our strong completion rate?`;
  } else if (data.velocityChangePoints > 5) {
    return `How can we sustain this velocity improvement in upcoming sprints?`;
  } else if (data.velocityChangePoints < -5) {
    return `What factors are causing the velocity decline and how can we address them?`;
  } else if (data.completedPct < 80) {
    return `What blockers are preventing us from meeting sprint commitments?`;
  }
  return `How can we optimize our sprint planning to improve delivery predictability?`;
}

// ============================================================================
// Velocity Trend Question Generator (Analyzes ALL 6 sprints patterns)
// ============================================================================

const VELOCITY_TREND_PROMPT = `You are an expert at generating crisp, actionable questions about velocity trends.

IMPORTANT RULES:
1. DO NOT repeat any numbers - the user can already see them on the chart
2. Keep the question SHORT (max 20 words)
3. Focus on ONE of these two categories:
   - WHY: Root cause analysis (why is velocity trending this way?)
   - HOW: Improvement strategy (how can we improve or stabilize velocity?)

## Examples of GOOD questions (notice: NO numbers, very crisp):

WHY-focused questions:
- "Why is velocity inconsistent across sprints and what's causing the variation?"
- "What factors are driving the velocity trend we're seeing?"

HOW-focused questions:
- "How can we sustain this velocity improvement trend?"
- "How can we stabilize velocity to achieve more predictable delivery?"

## BAD questions (DO NOT generate like these - they repeat numbers):
- "Over 6 sprints, we averaged 38 points with 25% variation..." (repeats numbers)
- "Our velocity grew from avg 32 to 42 points..." (repeats numbers)

Now generate ONE crisp question (max 20 words). Choose WHY or HOW based on relevance.
`;

export async function generateVelocityTrendQuestion(data: SprintVelocityTrendData): Promise<string> {
  // Calculate comprehensive trend analysis across all sprints
  const sprintPoints = data.sprints.map(s => s.points);

  // Calculate trend direction over all sprints (not just last 2)
  const halfLength = Math.floor(sprintPoints.length / 2);
  const firstHalfPoints = sprintPoints.slice(0, halfLength);
  const secondHalfPoints = sprintPoints.slice(halfLength);
  const firstHalfAvg = firstHalfPoints.length > 0 ? firstHalfPoints.reduce((a, b) => a + b, 0) / firstHalfPoints.length : 0;
  const secondHalfAvg = secondHalfPoints.length > 0 ? secondHalfPoints.reduce((a, b) => a + b, 0) / secondHalfPoints.length : 0;
  const overallTrend = secondHalfAvg > firstHalfAvg ? "upward" : secondHalfAvg < firstHalfAvg ? "downward" : "stable";
  const trendChangePct = firstHalfAvg > 0 ? Math.round(((secondHalfAvg - firstHalfAvg) / firstHalfAvg) * 100) : 0;

  // Detect volatility (high variance = inconsistent)
  const variance = sprintPoints.length > 0
    ? sprintPoints.reduce((sum, p) => sum + Math.pow(p - data.avgVelocity, 2), 0) / sprintPoints.length
    : 0;
  const stdDev = Math.sqrt(variance);
  const coefficientOfVariation = data.avgVelocity > 0 ? Math.round((stdDev / data.avgVelocity) * 100) : 0;
  const isVolatile = coefficientOfVariation > 20; // >20% variation is considered volatile

  const prompt = VELOCITY_TREND_PROMPT + JSON.stringify({
    sprintCount: data.sprints.length,
    overallTrend,
    trendChangePct,
    isVolatile,
  });

  const result = await generateQuestionWithRetry({
    prompt,
    maxTokens: 120,
    temperature: 0.7,
    timeoutMs: 20000,
    fallbackQuestion: getFallbackVelocityTrendQuestion({ overallTrend, trendChangePct, isVolatile }),
    contextLabel: 'VelocityTrend',
  });

  const question = result?.trim().replace(/^["']|["']$/g, '');
  if (question && question.length > 10 && question.length < 200) {
    return question;
  }

  return getFallbackVelocityTrendQuestion({ overallTrend, trendChangePct, isVolatile });
}

interface TrendAnalysis {
  overallTrend: string;
  trendChangePct: number;
  isVolatile: boolean;
}

function getFallbackVelocityTrendQuestion(analysis: TrendAnalysis): string {
  if (analysis.isVolatile) {
    return `Why is velocity inconsistent and how can we stabilize it?`;
  }
  if (analysis.overallTrend === 'upward' && analysis.trendChangePct > 10) {
    return `How can we sustain this velocity improvement trend?`;
  }
  if (analysis.overallTrend === 'downward' && analysis.trendChangePct < -10) {
    return `Why is velocity declining and what factors are contributing?`;
  }
  return `How can we consistently improve velocity over future sprints?`;
}

// ============================================================================
// Sprint Ranking Question Generator
// ============================================================================

const SPRINT_RANKING_PROMPT = `You are an expert at generating crisp, actionable questions about team rankings.

IMPORTANT RULES:
1. DO NOT repeat any numbers - the user can already see them on the card
2. Keep the question SHORT (max 20 words)
3. Focus on ONE of these two categories:
   - WHY: Root cause analysis (why is our ranking at this level?)
   - HOW: Improvement strategy (how can we improve our ranking?)

## Examples of GOOD questions (notice: NO numbers, very crisp):

WHY-focused questions:
- "Why are we not in the top tier and what's holding us back?"
- "What factors separate top-performing teams from our team?"

HOW-focused questions:
- "How can we adopt practices from top-performing teams to improve?"
- "What changes would help us move up in the rankings?"

## BAD questions (DO NOT generate like these - they repeat numbers):
- "We're ranked #2 out of 5 teams. What specific changes..." (repeats numbers)
- "At rank #4, what practices from top-performing teams..." (repeats numbers)

Now generate ONE crisp question (max 20 words). Choose WHY or HOW based on relevance.
`;

export async function generateSprintRankingQuestion(data: SprintRankingData): Promise<string> {
  const prompt = SPRINT_RANKING_PROMPT + JSON.stringify(data);

  const result = await generateQuestionWithRetry({
    prompt,
    maxTokens: 100,
    temperature: 0.7,
    timeoutMs: 20000,
    fallbackQuestion: getFallbackSprintRankingQuestion(data),
    contextLabel: 'SprintRanking',
  });

  const question = result?.trim().replace(/^["']|["']$/g, '');
  if (question && question.length > 10 && question.length < 200) {
    return question;
  }

  return getFallbackSprintRankingQuestion(data);
}

function getFallbackSprintRankingQuestion(data: SprintRankingData): string {
  if (data.rank === 1) {
    return `How can we maintain our top ranking performance?`;
  } else if (data.rank <= 3) {
    return `What changes would help us reach the top ranking?`;
  }
  return `What practices from top teams should we adopt to improve?`;
}

// ============================================================================
// Work Distribution Question Generator
// ============================================================================

const WORK_DISTRIBUTION_PROMPT = `You are an expert at generating crisp, actionable questions about work distribution.

IMPORTANT RULES:
1. DO NOT repeat any numbers - the user can already see them on the card
2. Keep the question SHORT (max 20 words)
3. Focus on ONE of these two categories:
   - WHY: Root cause analysis (why is work distributed this way?)
   - HOW: Improvement strategy (how can we improve work balance?)

## Examples of GOOD questions (notice: NO numbers, very crisp):

WHY-focused questions:
- "Why is defect fix work taking up so much of our capacity?"
- "What's causing the work distribution to be unbalanced?"

HOW-focused questions:
- "How can we reduce defect work to focus more on new features?"
- "Is this work distribution optimal for our product maturity stage?"

## BAD questions (DO NOT generate like these - they repeat numbers):
- "40% of our work is Defect Fixes. How can we reduce this..." (repeats numbers)
- "We're heavy on Features (60%). Is this the right balance..." (repeats numbers)

Now generate ONE crisp question (max 20 words). Choose WHY or HOW based on relevance.
`;

export async function generateWorkDistributionQuestion(data: WorkDistributionData): Promise<string> {
  const prompt = WORK_DISTRIBUTION_PROMPT + JSON.stringify({
    dominantCategory: data.dominantCategory,
    dominantPct: data.dominantPct,
  });

  const result = await generateQuestionWithRetry({
    prompt,
    maxTokens: 100,
    temperature: 0.7,
    timeoutMs: 20000,
    fallbackQuestion: getFallbackWorkDistributionQuestion(data),
    contextLabel: 'WorkDistribution',
  });

  const question = result?.trim().replace(/^["']|["']$/g, '');
  if (question && question.length > 10 && question.length < 200) {
    return question;
  }

  return getFallbackWorkDistributionQuestion(data);
}

function getFallbackWorkDistributionQuestion(data: WorkDistributionData): string {
  const defectFix = data.distribution.find(d => d.code === 'D');
  const defectPct = defectFix ? Math.round((defectFix.points / data.totalPoints) * 100) : 0;

  if (defectPct > 30) {
    return `Why is defect fix work high and how can we reduce technical debt?`;
  }
  return `Is our current work distribution optimal for our product stage?`;
}

// ============================================================================
// Commitment Accuracy Question Generator
// ============================================================================

const COMMITMENT_ACCURACY_PROMPT = `You are an expert at generating crisp, actionable questions about commitment accuracy.

IMPORTANT RULES:
1. DO NOT repeat any numbers - the user can already see them on the card
2. Keep the question SHORT (max 20 words)
3. Focus on ONE of these two categories:
   - WHY: Root cause analysis (why is accuracy at this level?)
   - HOW: Improvement strategy (how can we improve accuracy?)

## Examples of GOOD questions (notice: NO numbers, very crisp):

WHY-focused questions:
- "Why are we missing our commitment and what blockers are we facing?"
- "What's causing the gap between commitment and completion?"

HOW-focused questions:
- "How can we improve commitment accuracy for future sprints?"
- "Should we adjust our commitment approach based on recent performance?"

## BAD questions (DO NOT generate like these - they repeat numbers):
- "We achieved 42 points with 94% accuracy..." (repeats numbers)
- "At 78% accuracy, are we over-committing..." (repeats numbers)

Now generate ONE crisp question (max 20 words). Choose WHY or HOW based on relevance.
`;

export async function generateCommitmentAccuracyQuestion(data: CommitmentAccuracyData): Promise<string> {
  const prompt = COMMITMENT_ACCURACY_PROMPT + JSON.stringify({
    trend: data.trend,
    isHighAccuracy: data.completedPct >= 95,
    isLowAccuracy: data.completedPct < 80,
  });

  const result = await generateQuestionWithRetry({
    prompt,
    maxTokens: 100,
    temperature: 0.7,
    timeoutMs: 20000,
    fallbackQuestion: getFallbackCommitmentAccuracyQuestion(data),
    contextLabel: 'CommitmentAccuracy',
  });

  const question = result?.trim().replace(/^["']|["']$/g, '');
  if (question && question.length > 10 && question.length < 200) {
    return question;
  }

  return getFallbackCommitmentAccuracyQuestion(data);
}

function getFallbackCommitmentAccuracyQuestion(data: CommitmentAccuracyData): string {
  if (data.completedPct >= 95) {
    return `Should we increase commitment given our high accuracy rate?`;
  } else if (data.completedPct < 80) {
    return `Are we over-committing or facing blockers that hurt accuracy?`;
  }
  return `How can we improve our commitment accuracy to target levels?`;
}

// =============================================================================
// DATA-DRIVEN CARD-SPECIFIC QUESTION GENERATORS (LLM-GENERATED)
// =============================================================================

/**
 * Extended sprint metrics data for data-driven questions
 */
export interface SprintMetricsExtendedData {
  application_name: string;
  current_sprint: string;
  velocity: number;
  commitment: number;
  completed: number;
  completed_pct: number;
  velocity_change_points: number;
  velocity_change_pct?: number;
  rank?: number;
  total_teams?: number;
  work_distribution?: Array<{ label: string; code: string; points: number }>;
  defect_fix_pct?: number;
}

/**
 * Extended velocity trend data for chart questions
 */
export interface SprintVelocityTrendExtendedData extends SprintVelocityTrendData {
  trend_direction?: "growing" | "declining" | "stable" | "volatile";
  is_volatile?: boolean;
  coefficient_of_variation?: number;
  spike_sprint?: string;
  drop_sprint?: string;
}

/**
 * Suggested questions result with card-specific questions
 */
export interface SprintDataCardSuggestedQuestions {
  sprint_metrics: string[];
  sprint_velocity_chart: string[];
  sprint_ranking?: string[];
  sprint_work_distribution?: string[];
}

const SPRINT_METRICS_CARD_QUESTIONS_PROMPT = `You are an expert at generating specific, data-driven questions about sprint metrics.

CRITICAL RULES:
1. Generate EXACTLY 3 questions that reference the ACTUAL NUMBERS from the data below
2. Each question should be SHORT (max 20 words)
3. Questions MUST include specific data values (e.g., "38 story points", "92% completion rate")
4. Focus on WHY patterns exist and HOW to improve them
5. Use EXACT terminology: "velocity", "commitment", "completion rate", "story points"

## Card Data for {{application_name}}:
- Current Sprint: {{current_sprint}}
- Velocity: {{velocity}} story points
- Commitment: {{commitment}} story points
- Completed: {{completed}} ({{completed_pct}}%)
- Velocity Change: {{velocity_change}} points
{{additional_context}}

## Question Types (generate based on data patterns):
- If velocity increased: "How can we sustain the {{velocity_change}} point velocity improvement?"
- If velocity decreased: "Why did velocity drop by {{velocity_change}} points this sprint?"
- If completion < 80%: "Why is completion rate at {{completed_pct}}% and what blockers exist?"
- If completion > 95%: "Should we increase commitment given our {{completed_pct}}% completion rate?"
- If defect fix high: "Why is {{defect_pct}}% of capacity spent on defect fixes?"
- If rank low: "What can improve our team's rank from #{{rank}} of {{total}}?"

Return ONLY a JSON array of 3 question strings, nothing else:
["Question 1?", "Question 2?", "Question 3?"]`;

const SPRINT_VELOCITY_CHART_QUESTIONS_PROMPT = `You are an expert at generating specific, data-driven questions about velocity trends across sprints.

CRITICAL RULES:
1. Generate EXACTLY 3 questions that reference SPECIFIC sprint names and numbers from the data
2. Each question should be SHORT (max 25 words)
3. Questions MUST reference actual sprint names and velocity values (e.g., "Sprint 24.5", "dropped 15 points")
4. Focus on WHY trends/spikes/drops occurred and HOW to improve
5. Use terminology: "velocity", "sprint", "story points", "trend", "capacity"

## Application: {{application_name}}

## Sprint-by-Sprint Velocity:
{{sprint_data}}

## Trend Summary:
{{trend_summary}}

## Question Types (generate based on data patterns):
- If spike detected: "Why did velocity spike to {{spike_value}} in {{spike_sprint}}?"
- If drop detected: "What caused the velocity drop in {{drop_sprint}}?"
- If growing trend: "How can we sustain the velocity growth from {{first}} to {{last}}?"
- If declining trend: "Why has velocity declined {{pct}}% over the last {{count}} sprints?"
- If volatile: "Why is velocity inconsistent ranging from {{min}} to {{max}} points?"
- If stable: "How can we maintain this consistent velocity performance?"

Return ONLY a JSON array of 3 question strings, nothing else:
["Question 1?", "Question 2?", "Question 3?"]`;

/**
 * Generate LLM-based data-driven suggested questions for Sprint Metrics card
 */
export async function generateSprintMetricsCardQuestions(
  data: SprintMetricsExtendedData
): Promise<string[]> {
  let additionalContext = '';
  if (data.rank !== undefined && data.total_teams !== undefined) {
    additionalContext += `- Team Rank: #${data.rank} of ${data.total_teams}\n`;
  }
  if (data.defect_fix_pct !== undefined && data.defect_fix_pct > 20) {
    additionalContext += `- Defect Fix Work: ${data.defect_fix_pct}% of capacity\n`;
  }

  const prompt = SPRINT_METRICS_CARD_QUESTIONS_PROMPT
    .replace("{{application_name}}", data.application_name || "Unknown")
    .replace("{{current_sprint}}", data.current_sprint || "Current Sprint")
    .replace("{{velocity}}", String(data.velocity || 0))
    .replace("{{commitment}}", String(data.commitment || 0))
    .replace("{{completed}}", String(data.completed || 0))
    .replace("{{completed_pct}}", String(data.completed_pct || 0))
    .replace("{{velocity_change}}", String(data.velocity_change_points || 0))
    .replace("{{additional_context}}", additionalContext)
    .replace("{{defect_pct}}", String(data.defect_fix_pct || 0))
    .replace("{{rank}}", String(data.rank || 0))
    .replace("{{total}}", String(data.total_teams || 0));

  try {
    const result = await generateQuestionWithRetry({
      prompt,
      maxTokens: 200,
      temperature: 0.7,
      timeoutMs: 15000,
      fallbackQuestion: null,
      contextLabel: 'SprintMetricsCardQuestions',
    });

    if (result) {
      const jsonMatch = result.match(/\[[\s\S]*\]/);
      if (jsonMatch) {
        const questions = JSON.parse(jsonMatch[0]) as string[];
        if (Array.isArray(questions) && questions.length > 0) {
          console.log(`[SprintMetricsCardQuestions] LLM generated ${questions.length} questions`);
          return questions.slice(0, 3);
        }
      }
    }
  } catch (error: any) {
    console.error(`[SprintMetricsCardQuestions] LLM failed: ${error.message}`);
  }

  return generateSprintMetricsCardQuestionsFallback(data);
}

function generateSprintMetricsCardQuestionsFallback(data: SprintMetricsExtendedData): string[] {
  const questions: string[] = [];

  if (data.velocity_change_points < -5) {
    questions.push(`Why did velocity drop by ${Math.abs(data.velocity_change_points)} points this sprint?`);
  } else if (data.velocity_change_points > 5) {
    questions.push(`How can we sustain the ${data.velocity_change_points} point velocity improvement?`);
  }

  if (data.completed_pct < 80 && questions.length < 3) {
    questions.push(`Why is completion rate at ${data.completed_pct}% and what blockers exist?`);
  } else if (data.completed_pct >= 95 && questions.length < 3) {
    questions.push(`Should we increase commitment given our ${data.completed_pct}% completion rate?`);
  }

  if (data.defect_fix_pct !== undefined && data.defect_fix_pct > 30 && questions.length < 3) {
    questions.push(`Why is ${data.defect_fix_pct}% of capacity spent on defect fixes?`);
  }

  if (questions.length === 0) {
    questions.push(`How can we improve sprint velocity and predictability?`);
  }

  return questions.slice(0, 3);
}

/**
 * Generate LLM-based data-driven suggested questions for Sprint Velocity Chart card
 */
export async function generateSprintVelocityChartCardQuestions(
  data: SprintVelocityTrendExtendedData
): Promise<string[]> {
  if (!data.sprints || data.sprints.length === 0) {
    return ["What strategies can improve sprint velocity?"];
  }

  const sprintPoints = data.sprints.map(s => s.points);
  const minVelocity = Math.min(...sprintPoints);
  const maxVelocity = Math.max(...sprintPoints);

  const sprintDataStr = data.sprints.map(s =>
    `${s.name}: ${s.points} points`
  ).join('\n');

  const firstSprint = data.sprints[0];
  const lastSprint = data.sprints[data.sprints.length - 1];
  let trendSummary = '';

  if (firstSprint && lastSprint) {
    const change = lastSprint.points - firstSprint.points;
    const changePercent = firstSprint.points > 0 ? Math.round((change / firstSprint.points) * 100) : 0;

    if (change > 5) {
      trendSummary = `Trend: GROWING - Velocity increased from ${firstSprint.points} to ${lastSprint.points} (+${changePercent}%)`;
    } else if (change < -5) {
      trendSummary = `Trend: DECLINING - Velocity decreased from ${firstSprint.points} to ${lastSprint.points} (${changePercent}%)`;
    } else {
      trendSummary = `Trend: STABLE - Velocity around ${data.avgVelocity} points`;
    }

    // Check for volatility
    const variance = sprintPoints.reduce((sum, p) => sum + Math.pow(p - data.avgVelocity, 2), 0) / sprintPoints.length;
    const stdDev = Math.sqrt(variance);
    const cv = data.avgVelocity > 0 ? (stdDev / data.avgVelocity) * 100 : 0;
    if (cv > 25) {
      trendSummary += `\nVolatility: HIGH - Velocity ranges from ${minVelocity} to ${maxVelocity} points`;
    }

    // Detect spikes/drops
    for (let i = 1; i < data.sprints.length; i++) {
      const prev = data.sprints[i - 1];
      const curr = data.sprints[i];
      if (prev && curr) {
        if (curr.points > prev.points * 1.3) {
          trendSummary += `\nSpike in ${curr.name}: +${curr.points - prev.points} points`;
          break;
        }
        if (curr.points < prev.points * 0.7) {
          trendSummary += `\nDrop in ${curr.name}: -${prev.points - curr.points} points`;
          break;
        }
      }
    }
  }

  const prompt = SPRINT_VELOCITY_CHART_QUESTIONS_PROMPT
    .replace("{{application_name}}", "this team")
    .replace("{{sprint_data}}", sprintDataStr)
    .replace("{{trend_summary}}", trendSummary)
    .replace("{{first}}", firstSprint?.name || "")
    .replace("{{last}}", lastSprint?.name || "")
    .replace("{{min}}", String(minVelocity))
    .replace("{{max}}", String(maxVelocity));

  try {
    const result = await generateQuestionWithRetry({
      prompt,
      maxTokens: 250,
      temperature: 0.7,
      timeoutMs: 15000,
      fallbackQuestion: null,
      contextLabel: 'SprintVelocityChartCardQuestions',
    });

    if (result) {
      const jsonMatch = result.match(/\[[\s\S]*\]/);
      if (jsonMatch) {
        const questions = JSON.parse(jsonMatch[0]) as string[];
        if (Array.isArray(questions) && questions.length > 0) {
          console.log(`[SprintVelocityChartCardQuestions] LLM generated ${questions.length} questions`);
          return questions.slice(0, 3);
        }
      }
    }
  } catch (error: any) {
    console.error(`[SprintVelocityChartCardQuestions] LLM failed: ${error.message}`);
  }

  return generateSprintVelocityChartCardQuestionsFallback(data);
}

function generateSprintVelocityChartCardQuestionsFallback(data: SprintVelocityTrendExtendedData): string[] {
  const questions: string[] = [];

  if (data.sprints.length >= 2) {
    const firstSprint = data.sprints[0];
    const lastSprint = data.sprints[data.sprints.length - 1];
    if (firstSprint && lastSprint) {
      const change = lastSprint.points - firstSprint.points;
      if (change > 5) {
        questions.push(`How can we sustain the velocity growth from ${firstSprint.points} to ${lastSprint.points} points?`);
      } else if (change < -5) {
        questions.push(`Why has velocity declined from ${firstSprint.points} to ${lastSprint.points} points?`);
      }
    }
  }

  if (data.velocityChange !== undefined && Math.abs(data.velocityChange) > 10 && questions.length < 3) {
    if (data.velocityChange > 0) {
      questions.push(`What drove the ${data.velocityChange} point improvement this sprint?`);
    } else {
      questions.push(`What caused the ${Math.abs(data.velocityChange)} point drop this sprint?`);
    }
  }

  if (questions.length === 0) {
    questions.push(`How can we improve velocity consistency across sprints?`);
  }

  return questions.slice(0, 3);
}

/**
 * Generate all LLM-based suggested questions for all sprint data cards
 */
export async function generateAllSprintDataCardQuestions(
  metricsData: SprintMetricsExtendedData,
  velocityData?: SprintVelocityTrendExtendedData
): Promise<SprintDataCardSuggestedQuestions> {
  const [metricsQuestions, chartQuestions] = await Promise.all([
    generateSprintMetricsCardQuestions(metricsData),
    velocityData
      ? generateSprintVelocityChartCardQuestions(velocityData)
      : Promise.resolve(["How can we improve sprint velocity consistency?"]),
  ]);

  return {
    sprint_metrics: metricsQuestions,
    sprint_velocity_chart: chartQuestions,
  };
}
