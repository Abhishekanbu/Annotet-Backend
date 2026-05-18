/**
 * Question Generator - Generates contextual AI questions for card bulb icon clicks
 *
 * Uses few-shot prompting to generate meaningful, data-driven questions
 * that reference actual numbers from the card data.
 *
 * Updated: 2026-01-05 - Added timeout and retry logic (P1 Fix #5)
 */

import { generateQuestionWithRetry } from "./questionGenerationHelper";

// =============================================================================
// TYPES
// =============================================================================

export type CardType = "functional" | "operational" | "vulnerability" | "performance" | "quality";

export interface FunctionalDefectsData {
  application_name: string;
  total_open_defects: number;
  blocker_critical_count: number;
  high_count: number;
  others_count?: number;
  medium_count?: number;
  low_count?: number;
  current_sprint_name?: string;
}

export interface OperationalData {
  application_name: string;
  mttr_minutes?: number;
  mtta_minutes?: number;
  uptime_percent?: number;
  p1_incidents?: number;
  total_incidents?: number;
  sla_compliance_percent?: number;
}

export interface VulnerabilityData {
  application_name: string;
  total_vulnerabilities: number;
  critical_count: number;
  high_count: number;
  medium_count?: number;
  overdue_count?: number;
  avg_age_days?: number;
}

export interface PerformanceData {
  application_name: string;
  avg_response_time_ms?: number;
  p99_latency_ms?: number;
  error_rate_percent?: number;
  throughput_rpm?: number;
  availability_percent?: number;
}

// Sprint defect data for chart analysis
export interface SprintDefectDataPoint {
  sprint: string;
  prod_blocker_critical: number;
  prod_high: number;
  prod_others: number;
  qa_blocker_critical: number;
  qa_high: number;
  qa_others: number;
}

export interface FunctionalDefectsChartData {
  application_name: string;
  sprint_data: SprintDefectDataPoint[];
}

// Application Information card data (from CMDB)
export interface ApplicationInfoData {
  application_name: string;
  application_owner?: string;
  business_owner?: string;
  business_criticality?: string;
  data_classification?: string;
  install_status?: string;
  data_hosting?: string;
  // Optional: correlated metrics for context-aware questions
  total_defects?: number;
  critical_vulnerabilities?: number;
  total_vulnerabilities?: number;
  uptime_percent?: number;
  p1_incidents?: number;
}

// =============================================================================
// FEW-SHOT PROMPTS
// =============================================================================

const FUNCTIONAL_QUESTION_PROMPT = `You are an expert at generating specific, data-driven questions about software defect metrics.

RULES:
1. Generate ONE question that is SPECIFIC to the data below - reference the actual numbers and severity categories
2. Keep the question SHORT (max 25 words)
3. Focus on WHY - root cause analysis based on the specific data pattern
4. Use the EXACT terminology from the data (e.g., "blocker/critical", "high severity")

## Data for {{application_name}}:
- Total Open Defects: {{total_open_defects}}
- Blocker/Critical: {{blocker_critical_count}}
- High Severity: {{high_count}}
- Others (Medium/Low): {{others_count}}

## Examples of GOOD specific questions (reference actual numbers):
- "Why do {{blocker_critical_count}} blocker/critical defects persist in {{application_name}}?"
- "What's blocking resolution of the {{high_count}} high severity defects?"
- "Why hasn't the {{total_open_defects}} defect backlog decreased despite ongoing work?"
- "What root causes are driving the {{blocker_critical_count}} critical defects in production?"
- "Why are {{high_count}} high severity defects still open after multiple sprints?"
- "What systemic issues explain the {{total_open_defects}} accumulated defects?"

## BAD questions (too generic - avoid these):
- "How can we reduce defects?" (doesn't reference data)
- "What's the status?" (doesn't ask about root cause)
- "Can we fix the bugs?" (no specific numbers or categories)
- "What's happening with quality?" (too vague, no data reference)

Return ONLY the question, nothing else.`;

const OPERATIONAL_QUESTION_PROMPT = `You are an expert at generating crisp, actionable questions about operational metrics.

RULES:
1. DO NOT repeat any numbers - the user can already see them on the card
2. Keep the question SHORT (max 20 words)
3. Focus on ONE of these categories:
   - WHY: Root cause analysis (why do we have these issues?)
   - HOW: Improvement strategy (how can we improve?)

## Examples of GOOD questions (notice: NO numbers):

WHY-focused questions:
- "Why are P1 incidents recurring in {{application_name}}?"
- "What's causing the uptime degradation?"
- "Why is MTTR consistently high?"

HOW-focused questions:
- "How can we improve incident response time?"
- "What's our strategy to achieve 99.9% uptime?"
- "How should we reduce MTTA for faster detection?"

## BAD questions (DO NOT generate like these):
- "We had 3 P1 incidents last month..." (repeats numbers)
- "MTTR is 45 minutes..." (states the obvious)

Return ONLY the question, nothing else.`;

const FUNCTIONAL_CHART_QUESTION_PROMPT = `You are an expert at generating specific, data-driven questions about defect trends across sprints.

RULES:
1. Generate ONE question SPECIFIC to the trend data - reference actual sprint names
2. Keep the question SHORT (max 30 words)
3. Focus on WHY - root cause analysis for the specific pattern observed
4. Use terminology: "sprint", "PROD defects", "QA defects", "blocker/critical", "high severity"

## Application: {{application_name}}

## Sprint-by-Sprint Data:
{{all_sprints_data}}

## Summary Statistics:
{{summary_stats}}

## Trend Analysis:
{{trend_analysis}}

## Question Focus (based on pattern):
- SPIKE detected: Ask WHY that specific sprint had a spike
- DROP detected: Ask WHAT caused the improvement in that sprint
- Backlog GROWING: Ask WHY the backlog keeps growing despite fixes
- Backlog SHRINKING: Ask HOW to sustain/accelerate the reduction
- QA >> PROD: Ask WHY more defects found in QA than production
- PROD >> QA: Ask WHY production defects higher (test coverage gap?)

## Examples of GOOD questions (reference actual sprint names):
- "Why did Sprint 24.5 see a spike in blocker/critical defects compared to Sprint 24.4?"
- "What caused the significant drop in high severity defects during Sprint 24.3?"
- "Why is the QA defect count consistently higher than PROD across all sprints?"
- "Why hasn't the backlog decreased from Sprint 24.1 to Sprint 24.6?"

## BAD questions (too generic):
- "Why is the trend this way?" (no specific sprint reference)
- "How can we improve?" (doesn't identify specific pattern)

Return ONLY the question, nothing else.`;

const APPLICATION_INFO_QUESTION_PROMPT = `You are an expert at generating specific, data-driven questions about application health.

RULES:
1. Generate ONE question connecting the application's criticality to its current health state
2. Keep the question SHORT (max 25 words)
3. Focus on WHY - root cause analysis
4. Use terminology: "business-critical", "high criticality", "defects", "vulnerabilities", "incidents"

## Application: {{application_name}}
- Business Criticality: {{business_criticality}}
- Owner: {{application_owner}}
- Data Classification: {{data_classification}}
{{metrics_context}}

## Question Focus (based on criticality + health):
- CRITICAL/HIGH + has issues: Ask WHY a critical application has unresolved issues
- CRITICAL/HIGH + has incidents: Ask WHY incidents affect a business-critical system
- CRITICAL/HIGH + healthy: Ask HOW to maintain this critical application's health
- LOW/MEDIUM + issues: Ask WHETHER this needs more investment given criticality
- Healthy overall: Ask WHAT practices work and how to replicate

## Examples of GOOD questions:
- "Why does this business-critical application have unresolved defects in production?"
- "What's causing recurring incidents in {{application_name}} given high criticality?"
- "How is {{application_name}} maintaining zero critical issues - what practices replicate?"

## BAD questions:
- "How can we improve?" (not specific to criticality)
- "What's the status?" (doesn't ask root cause)

Return ONLY the question, nothing else.`;

const VULNERABILITY_QUESTION_PROMPT = `You are an expert at generating crisp, actionable questions about security vulnerabilities.

RULES:
1. DO NOT repeat any numbers - the user can see them on the card
2. Keep the question SHORT (max 20 words)
3. Focus on WHY (root cause) or HOW (improvement strategy)

## Application: {{application_name}}

## Examples of GOOD questions (NO numbers):

WHY-focused:
- "Why are critical vulnerabilities not remediated within SLA?"
- "What's causing vulnerabilities to become overdue?"
- "Why is our vulnerability backlog growing?"

HOW-focused:
- "How can we accelerate remediation of critical vulnerabilities?"
- "What's our strategy to reduce the vulnerability backlog?"
- "How should we prioritize remediation to minimize risk?"

## BAD questions (repeat numbers - avoid):
- "We have 12 critical vulnerabilities..." (repeats numbers)
- "34 vulnerabilities averaging 15 days..." (states obvious)

Return ONLY the question, nothing else.`;

// =============================================================================
// QUESTION GENERATION FUNCTIONS
// =============================================================================

/**
 * Generate a suggested question for the functional defects card
 */
export async function generateFunctionalQuestion(data: FunctionalDefectsData): Promise<string> {
  const prompt = FUNCTIONAL_QUESTION_PROMPT
    .replace("{{application_name}}", data.application_name || "Unknown")
    .replace("{{total_open_defects}}", String(data.total_open_defects || 0))
    .replace("{{blocker_critical_count}}", String(data.blocker_critical_count || 0))
    .replace("{{high_count}}", String(data.high_count || 0))
    .replace("{{others_count}}", String(data.others_count || 0));

  const result = await generateQuestionWithRetry({
    prompt,
    maxTokens: 80,
    temperature: 0.7,
    timeoutMs: 20000,
    fallbackQuestion: generateFunctionalQuestionFallback(data),
    contextLabel: 'FunctionalDefects',
  });

  return result?.trim() || generateFunctionalQuestionFallback(data);
}

/**
 * Fallback template-based question for functional defects
 */
function generateFunctionalQuestionFallback(data: FunctionalDefectsData): string {
  const { blocker_critical_count, total_open_defects } = data;

  if (blocker_critical_count > 0) {
    return `Why are critical defects not being resolved and what's blocking remediation?`;
  }

  if (total_open_defects > 50) {
    return `What's causing the defect backlog to grow despite ongoing fixes?`;
  }

  if (total_open_defects < 10 && blocker_critical_count === 0) {
    return `What practices are keeping defect counts low and how can we sustain this?`;
  }

  return `How should we prioritize defect resolution to minimize business risk?`;
}

/**
 * Generate a suggested question for the functional defects CHART (sprint trends)
 * Analyzes sprint-over-sprint data to identify spikes, drops, and patterns
 */
export async function generateFunctionalChartQuestion(data: FunctionalDefectsChartData): Promise<string> {
  if (!data.sprint_data || data.sprint_data.length === 0) {
    return `What strategies can we use to reduce the defect backlog for ${data.application_name}?`;
  }

  // Calculate totals for each sprint
  const sprintAnalysis = data.sprint_data.map(sprint => {
    const prodTotal = sprint.prod_blocker_critical + sprint.prod_high + sprint.prod_others;
    const qaTotal = sprint.qa_blocker_critical + sprint.qa_high + sprint.qa_others;
    const total = prodTotal + qaTotal;
    const critical = sprint.prod_blocker_critical + sprint.qa_blocker_critical;
    const high = sprint.prod_high + sprint.qa_high;
    const others = sprint.prod_others + sprint.qa_others;
    return {
      sprint: sprint.sprint,
      total,
      critical,
      high,
      others,
      prodTotal,
      qaTotal,
      prodCritical: sprint.prod_blocker_critical,
      qaCritical: sprint.qa_blocker_critical,
      prodHigh: sprint.prod_high,
      qaHigh: sprint.qa_high,
      prodOthers: sprint.prod_others,
      qaOthers: sprint.qa_others,
    };
  });

  // Early return if no sprint analysis data
  if (sprintAnalysis.length === 0) {
    return `What strategies can we use to reduce the defect backlog for ${data.application_name}?`;
  }

  // Format all sprints data for the prompt
  const allSprintsData = sprintAnalysis.map(s =>
    `${s.sprint}: Total=${s.total} (Critical=${s.critical}, High=${s.high}, Others=${s.others}) | PROD=${s.prodTotal}, QA=${s.qaTotal}`
  ).join('\n');

  // Calculate summary statistics across all sprints
  const firstSprint = sprintAnalysis[0]!; // Non-null assertion: array has at least 1 element (checked above)
  const lastSprint = sprintAnalysis[sprintAnalysis.length - 1]!; // Non-null assertion: array has at least 1 element
  const totalAcrossAllSprints = sprintAnalysis.reduce((sum, s) => sum + s.total, 0);
  const avgPerSprint = Math.round(totalAcrossAllSprints / sprintAnalysis.length);

  // Find dominant category
  const totalCritical = sprintAnalysis.reduce((sum, s) => sum + s.critical, 0);
  const totalHigh = sprintAnalysis.reduce((sum, s) => sum + s.high, 0);
  const totalOthers = sprintAnalysis.reduce((sum, s) => sum + s.others, 0);
  const totalProd = sprintAnalysis.reduce((sum, s) => sum + s.prodTotal, 0);
  const totalQa = sprintAnalysis.reduce((sum, s) => sum + s.qaTotal, 0);

  let dominantCategory = 'Others';
  if (totalCritical >= totalHigh && totalCritical >= totalOthers) dominantCategory = 'Critical';
  else if (totalHigh >= totalOthers) dominantCategory = 'High';

  const summaryStats = `
- First Sprint (${firstSprint.sprint}): ${firstSprint.total} defects
- Last Sprint (${lastSprint.sprint}): ${lastSprint.total} defects
- Change: ${lastSprint.total - firstSprint.total} defects (${firstSprint.total > 0 ? Math.round(((lastSprint.total - firstSprint.total) / firstSprint.total) * 100) : 0}%)
- Average per sprint: ${avgPerSprint}
- Total across 6 sprints: Critical=${totalCritical}, High=${totalHigh}, Others=${totalOthers}
- PROD vs QA split: PROD=${totalProd}, QA=${totalQa}
- Dominant category: ${dominantCategory} (${dominantCategory === 'Critical' ? totalCritical : dominantCategory === 'High' ? totalHigh : totalOthers} total)`;

  // Determine overall trend
  let trendAnalysis = '';
  const backlogChange = lastSprint.total - firstSprint.total;
  const changePercent = firstSprint.total > 0 ? Math.round((backlogChange / firstSprint.total) * 100) : 0;

  if (backlogChange > 0) {
    trendAnalysis = `GROWING: Backlog increased from ${firstSprint.total} to ${lastSprint.total} (+${backlogChange}, +${changePercent}%)`;
  } else if (backlogChange < 0) {
    trendAnalysis = `SHRINKING: Backlog reduced from ${firstSprint.total} to ${lastSprint.total} (${backlogChange}, ${changePercent}%)`;
  } else {
    trendAnalysis = `STABLE: Backlog unchanged at ${lastSprint.total} defects`;
  }

  // Add pattern analysis
  const totals = sprintAnalysis.map(s => s.total);
  const isConsistentlyHigh = totals.every(t => t > 50);
  const isConsistentlyLow = totals.every(t => t < 10);
  const hasSpike = totals.some((t, i) => i > 0 && totals[i-1] !== undefined && t > totals[i-1]! * 1.5);
  const hasDrop = totals.some((t, i) => i > 0 && totals[i-1] !== undefined && t < totals[i-1]! * 0.5);

  if (isConsistentlyHigh) trendAnalysis += '\nPattern: Consistently high backlog (50+ defects every sprint)';
  if (isConsistentlyLow) trendAnalysis += '\nPattern: Well-maintained low backlog (<10 defects)';
  if (hasSpike) trendAnalysis += '\nPattern: Contains spike(s) - sudden increase detected';
  if (hasDrop) trendAnalysis += '\nPattern: Contains significant drop(s) - good progress';

  // QA vs PROD analysis
  if (totalQa > totalProd * 2) {
    trendAnalysis += `\nQA dominates: ${totalQa} QA defects vs ${totalProd} PROD (${Math.round(totalQa/totalProd)}:1 ratio)`;
  } else if (totalProd > totalQa * 1.5) {
    trendAnalysis += `\nPROD dominates: ${totalProd} PROD defects vs ${totalQa} QA - potential test coverage gap`;
  }

  const prompt = FUNCTIONAL_CHART_QUESTION_PROMPT
    .replace("{{application_name}}", data.application_name || "Unknown")
    .replace("{{all_sprints_data}}", allSprintsData)
    .replace("{{summary_stats}}", summaryStats)
    .replace("{{trend_analysis}}", trendAnalysis);

  console.log(`[FunctionalChart] Generating 6-sprint analysis question for ${data.application_name}...`);

  const result = await generateQuestionWithRetry({
    prompt,
    maxTokens: 150,
    temperature: 0.7,
    timeoutMs: 20000, // Increased timeout to 15 seconds for complex 6-sprint analysis
    fallbackQuestion: null, // Don't use fallback in retry - we want LLM response
    contextLabel: 'FunctionalChart',
  });

  if (result) {
    console.log(`[FunctionalChart] LLM generated question: ${result.trim()}`);
    return result.trim();
  }

  // Only use fallback if LLM completely fails
  console.log(`[FunctionalChart] LLM failed, using fallback question`);
  return generateFunctionalChartQuestionFallback(data);
}

/**
 * Fallback template-based question for functional defects chart
 */
function generateFunctionalChartQuestionFallback(_data: FunctionalDefectsChartData): string {
  return `What's causing the defect trend and how can we improve it?`;
}

/**
 * Generate a suggested question for the Application Information card
 * Correlates CMDB data with health metrics for strategic questions
 */
export async function generateApplicationInfoQuestion(data: ApplicationInfoData): Promise<string> {
  // Build metrics context if available
  let metricsContext = '';
  const metrics: string[] = [];

  if (data.total_defects !== undefined) {
    metrics.push(`Total Defects: ${data.total_defects}`);
  }
  if (data.critical_vulnerabilities !== undefined && data.critical_vulnerabilities > 0) {
    metrics.push(`Critical Defects: ${data.critical_vulnerabilities}`);
  }
  if (data.total_vulnerabilities !== undefined) {
    metrics.push(`Total Vulnerabilities: ${data.total_vulnerabilities}`);
  }
  if (data.critical_vulnerabilities !== undefined && data.critical_vulnerabilities > 0) {
    metrics.push(`Critical Vulnerabilities: ${data.critical_vulnerabilities}`);
  }
  if (data.uptime_percent !== undefined) {
    metrics.push(`Uptime: ${data.uptime_percent}%`);
  }
  if (data.p1_incidents !== undefined && data.p1_incidents > 0) {
    metrics.push(`P1 Incidents: ${data.p1_incidents}`);
  }

  if (metrics.length > 0) {
    metricsContext = `\nCorrelated Metrics:\n${metrics.join('\n')}`;
  }

  const prompt = APPLICATION_INFO_QUESTION_PROMPT
    .replace("{{application_name}}", data.application_name || "Unknown")
    .replace("{{application_owner}}", data.application_owner || "Not specified")
    .replace("{{business_owner}}", data.business_owner || "Not specified")
    .replace("{{business_criticality}}", data.business_criticality || "Not specified")
    .replace("{{data_classification}}", data.data_classification || "Not specified")
    .replace("{{install_status}}", data.install_status || "Not specified")
    .replace("{{data_hosting}}", data.data_hosting || "Not specified")
    .replace("{{metrics_context}}", metricsContext);

  const result = await generateQuestionWithRetry({
    prompt,
    maxTokens: 100,
    temperature: 0.7,
    timeoutMs: 20000,
    fallbackQuestion: generateApplicationInfoQuestionFallback(data),
    contextLabel: 'ApplicationInfo',
  });

  return result?.trim() || generateApplicationInfoQuestionFallback(data);
}

/**
 * Fallback template-based question for Application Information card
 */
function generateApplicationInfoQuestionFallback(data: ApplicationInfoData): string {
  const { business_criticality, critical_vulnerabilities, p1_incidents } = data;

  const isCritical = business_criticality?.toUpperCase().includes('CRITICAL');

  if (isCritical && critical_vulnerabilities && critical_vulnerabilities > 0) {
    return `Why does this critical application have unresolved issues?`;
  }

  if (isCritical && p1_incidents && p1_incidents > 0) {
    return `What's causing incidents in this critical application?`;
  }

  if (isCritical) {
    return `How can we maintain the health of this critical application?`;
  }

  return `How should we prioritize investments for this application?`;
}

/**
 * Generate a suggested question for the operational card
 */
export async function generateOperationalQuestion(data: OperationalData): Promise<string> {
  const prompt = OPERATIONAL_QUESTION_PROMPT
    .replace("{{application_name}}", data.application_name || "Unknown");

  // Fallback logic - crisp, no numbers
  const getFallback = () => {
    if (data.p1_incidents && data.p1_incidents > 0) {
      return `Why are P1 incidents occurring and what's the prevention strategy?`;
    }
    return `How can we improve operational reliability and reduce incidents?`;
  };

  const result = await generateQuestionWithRetry({
    prompt,
    maxTokens: 80,
    temperature: 0.7,
    timeoutMs: 20000,
    fallbackQuestion: getFallback(),
    contextLabel: 'OperationalQuestionLegacy',
  });

  return result?.trim() || getFallback();
}

/**
 * Generate a suggested question for the vulnerability card
 */
export async function generateVulnerabilityQuestion(data: VulnerabilityData): Promise<string> {
  const prompt = VULNERABILITY_QUESTION_PROMPT
    .replace("{{application_name}}", data.application_name || "Unknown");

  // Fallback logic - crisp, no numbers
  const getFallback = () => {
    if (data.critical_count > 0) {
      return `Why are critical vulnerabilities not being remediated within SLA?`;
    }
    return `How can we accelerate vulnerability remediation?`;
  };

  const result = await generateQuestionWithRetry({
    prompt,
    maxTokens: 80,
    temperature: 0.7,
    timeoutMs: 20000,
    fallbackQuestion: getFallback(),
    contextLabel: 'VulnerabilityQuestionLegacy',
  });

  return result?.trim() || getFallback();
}

/**
 * Main entry point - generate question based on card type
 */
export async function generateSuggestedQuestion(
  cardType: CardType,
  data: FunctionalDefectsData | OperationalData | VulnerabilityData | PerformanceData
): Promise<string> {
  switch (cardType) {
    case "functional":
      return generateFunctionalQuestion(data as FunctionalDefectsData);
    case "operational":
      return generateOperationalQuestion(data as OperationalData);
    case "vulnerability":
      return generateVulnerabilityQuestion(data as VulnerabilityData);
    case "performance":
      return `How can we improve application performance and reduce latency?`;
    case "quality":
      return `How can we improve code quality and reduce technical debt?`;
    default:
      return `How can we improve this metric?`;
  }
}

// =============================================================================
// DATA-DRIVEN SUGGESTED QUESTIONS FOR FUNCTIONAL METRICS CARDS (LLM-GENERATED)
// =============================================================================

/**
 * Extended functional defects data with environment breakdown for data-driven questions
 */
export interface FunctionalDefectsExtendedData {
  application_name: string;
  // Current totals
  total_open_defects: number;
  blocker_critical_count: number;
  high_count: number;
  medium_count?: number;
  low_count?: number;
  others_count?: number;
  // Environment breakdown (QA vs Prod)
  qa_total?: number;
  prod_total?: number;
  qa_blocker_critical?: number;
  prod_blocker_critical?: number;
  qa_high?: number;
  prod_high?: number;
  // Velocity/trend data
  defect_resolution_rate?: number | string;
  velocity_ratio?: number;
  // Cross-sprint data
  backlog_trend?: "growing" | "reducing" | "stable";
  overall_backlog_change?: number;
  overall_backlog_change_pct?: number;
  consecutive_growth_sprints?: number;
  consecutive_reduction_sprints?: number;
  // Carry-over
  carried_over_count?: number;
  carry_over_percent?: number;
  // Allocation
  avg_defect_allocation_pct?: number;
  avg_defect_completion_pct?: number;
  // Sprint info
  current_sprint_name?: string;
  sprint_count?: number;
}

/**
 * Extended chart data with trend analysis for data-driven questions
 */
export interface FunctionalDefectsChartExtendedData extends FunctionalDefectsChartData {
  // Trend analysis
  backlog_trend?: "growing" | "reducing" | "stable";
  overall_backlog_change?: number;
  first_sprint_backlog?: number;
  last_sprint_backlog?: number;
  // Spike detection
  spike_sprint?: string;
  spike_increase?: number;
  // Drop detection
  drop_sprint?: string;
  drop_decrease?: number;
  // Environment comparison
  total_qa?: number;
  total_prod?: number;
}

/**
 * Suggested questions result with card-specific questions
 * Each card name maps to an array of suggested questions
 */
export interface FunctionalCardSuggestedQuestions {
  // Key = card identifier for UI to match, Value = array of questions
  functional_defect_metrics: string[];
  functional_defect_chart: string[];
}

// =============================================================================
// LLM PROMPTS FOR DATA-DRIVEN QUESTION GENERATION
// =============================================================================

const FUNCTIONAL_METRICS_CARD_QUESTIONS_PROMPT = `You are an expert at generating specific, data-driven questions about software defect metrics.

RULES:
1. Generate EXACTLY 3 questions that reference ACTUAL NUMBERS from the data
2. Each question SHORT (max 20 words)
3. Include specific values (e.g., "the 15 open defects", "5 blocker/critical defects")
4. Focus on WHY patterns exist or HOW to improve
5. Use terminology: "blocker/critical", "high severity", "QA defects", "PROD defects"

## Data for {{application_name}}:
- Total Open: {{total_open_defects}}
- Blocker/Critical: {{blocker_critical_count}}
- High Severity: {{high_count}}
- Others: {{others_count}}
{{environment_context}}
{{velocity_context}}
{{carryover_context}}

## Question Types (pick 3 based on data):
- blocker/critical > 0: "How can I reduce the X blocker/critical defects?" or "Why are X critical defects in production?"
- high severity > 0: "What's blocking resolution of X high severity defects?"
- total > 30: "What strategies reduce the X open defects?"
- QA >> PROD: "Why are most defects (X) found in QA vs production (Y)?"
- PROD >> QA: "Why does production have X defects vs QA (Y)?"
- resolution rate low: "Why is defect resolution rate only X%?"
- carry-over high: "Why are X% defects carried over between sprints?"
- velocity < 1: "Why are defects found faster than fixed?"
- defects low (<5): "What practices keep defect counts at X?"

Return ONLY JSON array of 3 questions:
["Question 1?", "Question 2?", "Question 3?"]`;

const FUNCTIONAL_CHART_CARD_QUESTIONS_PROMPT = `You are an expert at generating specific, data-driven questions about defect trends across sprints.

RULES:
1. Generate EXACTLY 3 questions referencing SPECIFIC sprint names and numbers
2. Each question SHORT (max 25 words)
3. Reference actual sprint names and values (e.g., "Sprint 24.5", "45% increase")
4. Focus on WHY trends/spikes/drops occurred or HOW to improve
5. Use terminology: "sprint", "backlog", "PROD defects", "QA defects", "blocker/critical"

## Application: {{application_name}}

## Sprint Data:
{{sprint_data}}

## Trend Summary:
{{trend_summary}}

## Question Types (pick 3 based on data):
- Spike: "Why did {{spike_sprint}} see X% spike in defects?"
- Drop: "What caused defect reduction in {{drop_sprint}}?"
- Backlog growing: "Why backlog grown X% from {{first_sprint}} to {{last_sprint}}?"
- Backlog reducing: "How did team achieve X% backlog reduction?"
- PROD > QA: "Why production defects (X) higher than QA (Y) across sprints?"
- QA >> PROD: "Why QA catching more defects (X) vs production (Y)?"
- Consistently high: "Why defect backlog consistently high (30+) all sprints?"
- Consistently low: "What practices keep defect count consistently low?"

Return ONLY JSON array of 3 questions:
["Question 1?", "Question 2?", "Question 3?"]`;

/**
 * Generate LLM-based data-driven suggested questions for Functional Defect Metrics card
 * Uses actual metrics data to generate specific, contextual questions
 *
 * @param data - Functional defects data with actual metrics
 * @returns Array of 2-3 relevant, data-driven questions generated by LLM
 */
export async function generateFunctionalMetricsCardQuestions(
  data: FunctionalDefectsExtendedData
): Promise<string[]> {
  // Build context strings based on available data
  let environmentContext = '';
  if (data.qa_total !== undefined && data.prod_total !== undefined) {
    environmentContext = `- QA Total: ${data.qa_total}
- PROD Total: ${data.prod_total}`;
    if (data.prod_blocker_critical !== undefined && data.prod_blocker_critical > 0) {
      environmentContext += `\n- PROD Blocker/Critical: ${data.prod_blocker_critical}`;
    }
  }

  let velocityContext = '';
  if (data.defect_resolution_rate !== undefined) {
    velocityContext = `- Defect Resolution Rate: ${data.defect_resolution_rate}%`;
  }
  if (data.velocity_ratio !== undefined) {
    velocityContext += velocityContext ? `\n- Velocity Ratio (fixed/new): ${data.velocity_ratio}` : `- Velocity Ratio (fixed/new): ${data.velocity_ratio}`;
  }

  let carryoverContext = '';
  if (data.carry_over_percent !== undefined) {
    carryoverContext = `- Carry-Over Rate: ${data.carry_over_percent}%`;
  }

  const prompt = FUNCTIONAL_METRICS_CARD_QUESTIONS_PROMPT
    .replace("{{application_name}}", data.application_name || "Unknown")
    .replace("{{total_open_defects}}", String(data.total_open_defects || 0))
    .replace("{{blocker_critical_count}}", String(data.blocker_critical_count || 0))
    .replace("{{high_count}}", String(data.high_count || 0))
    .replace("{{others_count}}", String(data.others_count || 0))
    .replace("{{environment_context}}", environmentContext || "")
    .replace("{{velocity_context}}", velocityContext || "")
    .replace("{{carryover_context}}", carryoverContext || "");

  try {
    const result = await generateQuestionWithRetry({
      prompt,
      maxTokens: 200,
      temperature: 0.7,
      timeoutMs: 15000,
      fallbackQuestion: null,
      contextLabel: 'FunctionalMetricsCardQuestions',
    });

    if (result) {
      // Parse JSON array from response
      const jsonMatch = result.match(/\[[\s\S]*\]/);
      if (jsonMatch) {
        const questions = JSON.parse(jsonMatch[0]) as string[];
        if (Array.isArray(questions) && questions.length > 0) {
          console.log(`[FunctionalMetricsCardQuestions] LLM generated ${questions.length} questions`);
          return questions.slice(0, 3);
        }
      }
    }
  } catch (error: any) {
    console.error(`[FunctionalMetricsCardQuestions] LLM failed: ${error.message}`);
  }

  // Fallback to template-based questions if LLM fails
  return generateFunctionalMetricsCardQuestionsFallback(data);
}

/**
 * Fallback template-based questions for metrics card when LLM fails
 */
function generateFunctionalMetricsCardQuestionsFallback(data: FunctionalDefectsExtendedData): string[] {
  const questions: string[] = [];
  const appName = data.application_name || "this application";

  if (data.blocker_critical_count > 0) {
    questions.push(`How can I reduce the ${data.blocker_critical_count} blocker/critical defect${data.blocker_critical_count > 1 ? 's' : ''} in ${appName}?`);
  }

  if (data.high_count > 0 && questions.length < 3) {
    questions.push(`What's blocking resolution of the ${data.high_count} high severity defect${data.high_count > 1 ? 's' : ''}?`);
  }

  if (questions.length < 3 && data.total_open_defects > 20) {
    questions.push(`What strategies can reduce the ${data.total_open_defects} total open defects?`);
  }

  if (questions.length === 0) {
    questions.push(`How should we prioritize defect resolution for ${appName}?`);
  }

  return questions.slice(0, 3);
}

/**
 * Generate LLM-based data-driven suggested questions for Functional Defects Chart card
 * Uses sprint trend analysis to generate specific, contextual questions
 *
 * @param data - Chart data with sprint-by-sprint defect counts
 * @returns Array of 2-3 relevant, data-driven questions generated by LLM
 */
export async function generateFunctionalChartCardQuestions(
  data: FunctionalDefectsChartExtendedData
): Promise<string[]> {
  if (!data.sprint_data || data.sprint_data.length === 0) {
    return ["What strategies can we use to reduce the defect backlog?"];
  }

  // Build sprint data string
  const sprintAnalysis = data.sprint_data.map(sprint => {
    const prodTotal = sprint.prod_blocker_critical + sprint.prod_high + sprint.prod_others;
    const qaTotal = sprint.qa_blocker_critical + sprint.qa_high + sprint.qa_others;
    return {
      sprint: sprint.sprint,
      total: prodTotal + qaTotal,
      prodTotal,
      qaTotal,
    };
  });

  const sprintDataStr = sprintAnalysis.map(s =>
    `${s.sprint}: Total=${s.total} (PROD=${s.prodTotal}, QA=${s.qaTotal})`
  ).join('\n');

  // Analyze trend
  const firstSprint = sprintAnalysis[0];
  const lastSprint = sprintAnalysis[sprintAnalysis.length - 1];
  let trendSummary = '';

  if (firstSprint && lastSprint) {
    const change = lastSprint.total - firstSprint.total;
    const changePercent = firstSprint.total > 0 ? Math.round((change / firstSprint.total) * 100) : 0;

    if (change > 0) {
      trendSummary = `Trend: GROWING - Backlog increased from ${firstSprint.total} to ${lastSprint.total} (+${changePercent}%)`;
    } else if (change < 0) {
      trendSummary = `Trend: REDUCING - Backlog decreased from ${firstSprint.total} to ${lastSprint.total} (${changePercent}%)`;
    } else {
      trendSummary = `Trend: STABLE - Backlog unchanged at ${lastSprint.total}`;
    }

    // Detect spikes
    for (let i = 1; i < sprintAnalysis.length; i++) {
      const prev = sprintAnalysis[i - 1];
      const curr = sprintAnalysis[i];
      if (prev && curr && prev.total > 0 && curr.total > prev.total * 1.3) {
        trendSummary += `\nSpike detected in ${curr.sprint}: +${Math.round((curr.total - prev.total) / prev.total * 100)}%`;
        break;
      }
    }

    // QA vs PROD comparison
    const totalQA = sprintAnalysis.reduce((sum, s) => sum + s.qaTotal, 0);
    const totalProd = sprintAnalysis.reduce((sum, s) => sum + s.prodTotal, 0);
    trendSummary += `\nTotal across sprints: PROD=${totalProd}, QA=${totalQA}`;
  }

  const prompt = FUNCTIONAL_CHART_CARD_QUESTIONS_PROMPT
    .replace("{{application_name}}", data.application_name || "Unknown")
    .replace("{{sprint_data}}", sprintDataStr)
    .replace("{{trend_summary}}", trendSummary)
    .replace("{{first_sprint}}", firstSprint?.sprint || "")
    .replace("{{last_sprint}}", lastSprint?.sprint || "");

  try {
    const result = await generateQuestionWithRetry({
      prompt,
      maxTokens: 250,
      temperature: 0.7,
      timeoutMs: 15000,
      fallbackQuestion: null,
      contextLabel: 'FunctionalChartCardQuestions',
    });

    if (result) {
      // Parse JSON array from response
      const jsonMatch = result.match(/\[[\s\S]*\]/);
      if (jsonMatch) {
        const questions = JSON.parse(jsonMatch[0]) as string[];
        if (Array.isArray(questions) && questions.length > 0) {
          console.log(`[FunctionalChartCardQuestions] LLM generated ${questions.length} questions`);
          return questions.slice(0, 3);
        }
      }
    }
  } catch (error: any) {
    console.error(`[FunctionalChartCardQuestions] LLM failed: ${error.message}`);
  }

  // Fallback
  return generateFunctionalChartCardQuestionsFallback(data, sprintAnalysis);
}

/**
 * Fallback template-based questions for chart card when LLM fails
 */
function generateFunctionalChartCardQuestionsFallback(
  data: FunctionalDefectsChartExtendedData,
  sprintAnalysis: { sprint: string; total: number; prodTotal: number; qaTotal: number }[]
): string[] {
  const questions: string[] = [];

  if (sprintAnalysis.length >= 2) {
    const firstSprint = sprintAnalysis[0];
    const lastSprint = sprintAnalysis[sprintAnalysis.length - 1];

    if (firstSprint && lastSprint) {
      const change = lastSprint.total - firstSprint.total;
      if (change > 0) {
        questions.push(`Why has the backlog grown from ${firstSprint.total} to ${lastSprint.total} defects?`);
      } else if (change < 0) {
        questions.push(`How did the team reduce defects from ${firstSprint.total} to ${lastSprint.total}?`);
      }
    }
  }

  if (questions.length === 0) {
    questions.push(`What's causing the defect trend for ${data.application_name}?`);
  }

  return questions.slice(0, 3);
}

/**
 * Generate all LLM-based suggested questions for all functional metrics cards
 * Returns a map of card names to their suggested questions for UI integration
 *
 * @param metricsData - Functional defects metrics data
 * @param chartData - Sprint trend chart data
 * @returns Object with card-name-specific question arrays
 */
export async function generateAllFunctionalCardQuestions(
  metricsData: FunctionalDefectsExtendedData,
  chartData?: FunctionalDefectsChartExtendedData
): Promise<FunctionalCardSuggestedQuestions> {
  // Generate questions in parallel for better performance
  const [metricsQuestions, chartQuestions] = await Promise.all([
    generateFunctionalMetricsCardQuestions(metricsData),
    chartData
      ? generateFunctionalChartCardQuestions(chartData)
      : Promise.resolve(["What strategies can reduce the defect backlog?"]),
  ]);

  return {
    functional_defect_metrics: metricsQuestions,
    functional_defect_chart: chartQuestions,
  };
}
