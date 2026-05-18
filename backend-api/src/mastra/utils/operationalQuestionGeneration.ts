/**
 * Operational Metrics Question Generator - Generates contextual AI questions for operational card bulb icon clicks
 *
 * Uses few-shot prompting to generate meaningful, data-driven questions
 * that reference actual metrics from the operational metrics cards.
 *
 * Updated: 2026-01-05 - Added timeout and retry logic (P1 Fix #5)
 */

import { generateQuestionWithRetry } from "./questionGenerationHelper";

// =============================================================================
// TYPES
// =============================================================================

export interface OperationalAppInfoData {
  application_name: string;
  application_owner?: string;
  business_owner?: string;
  business_criticality?: string;
  data_classification?: string;
  install_status?: string;
  data_hosting?: string;
  // Correlated metrics for context
  uptime_percent?: number;
  total_incidents?: number;
  critical_incidents?: number;
}

export interface OperationalMetricsData {
  application_name: string;
  uptime_percent: number;
  total_incidents: number;
  mttr_minutes: number;
  mtta_minutes: number;
  system_status: string;
  uptime_trend?: "up" | "down" | "stable";
}

export interface OperationalTrendsData {
  application_name: string;
  monthly_data: Array<{
    month: string;
    uptime: number;
    incidents: number;
  }>;
}

export interface ProductionIncidentsData {
  application_name: string;
  total_incidents: number;
  p1_critical: number;
  p2_high: number;
  p3_medium: number;
  p4_low: number;
  badge_status: "good" | "warning" | "critical";
}

export interface UptimeData {
  application_name: string;
  uptime_percent: number;
  target_sla: number;
  total_downtime_hours: number;
  system_status: string;
  badge_status: "good" | "warning" | "critical";
}

export interface MttrMttaData {
  application_name: string;
  mttr_minutes: number;
  mtta_minutes: number;
  mttr_target?: number;
  mtta_target?: number;
  badge_status: "good" | "warning" | "critical";
}

export interface BackupStatusData {
  application_name: string;
  last_backup: string;
  backup_frequency: string;
  success_rate_percent: number;
  badge_status: "good" | "warning" | "critical";
}

// =============================================================================
// FEW-SHOT PROMPTS
// =============================================================================

const OPERATIONAL_APP_INFO_PROMPT = `Generate ONE simple operational question (max 15 words, NO numbers).

Focus on WHY (root cause) OR HOW (improve):

GOOD examples:
- "Why is this critical application experiencing reliability issues?"
- "How should we set SLA targets for this application's criticality level?"
- "What investments would improve operational stability for this application?"

Application: {{application_name}}

Return ONLY the question:`;

const OPERATIONAL_METRICS_PROMPT = `Generate ONE simple operational metrics question (max 15 words, NO numbers).

Focus on WHY (root cause) OR HOW (improve):

GOOD examples:
- "Why are we experiencing frequent incidents and what can we do proactively?"
- "How can we improve uptime and reduce incident response time?"
- "What proactive monitoring could help prevent future incidents?"

Application: {{application_name}}
Status: {{system_status}}

Return ONLY the question:`;

const OPERATIONAL_TRENDS_PROMPT = `Generate ONE simple trend question (max 15 words, NO numbers).

Focus on WHY (root cause) OR HOW (improve):

GOOD examples:
- "Why are incidents trending this way and what's causing the pattern?"
- "How can we sustain uptime improvements and prevent regression?"
- "What automation could help reduce our incident baseline?"

Application: {{application_name}}

Return ONLY the question:`;

const PRODUCTION_INCIDENTS_PROMPT = `Generate ONE simple incident question (max 15 words, NO numbers).

Focus on WHY (root cause) OR HOW (prevent/reduce):

GOOD examples:
- "Why are critical incidents occurring and what can we do to prevent them?"
- "How can we implement proactive monitoring to catch issues earlier?"
- "What common patterns exist across incidents that we can address?"

Application: {{application_name}}

Return ONLY the question:`;

const UPTIME_PROMPT = `Generate ONE simple uptime question (max 15 words, NO numbers).

Focus on WHY (root cause) OR HOW (improve):

GOOD examples:
- "Why are we not meeting SLA targets and what's causing downtime?"
- "How can we improve uptime to meet our SLA commitments?"
- "Should we increase our SLA commitment given current performance?"

Application: {{application_name}}
Status: {{system_status}}

Return ONLY the question:`;

const MTTR_MTTA_PROMPT = `Generate ONE simple incident response question (max 15 words, NO numbers).

Focus on WHY (root cause) OR HOW (improve):

GOOD examples:
- "Why is mean time to recovery above target and what can we automate?"
- "How can we reduce incident response time with better runbooks?"
- "What automation would help us achieve our response time targets?"

Application: {{application_name}}

Return ONLY the question:`;

const BACKUP_STATUS_PROMPT = `Generate ONE simple backup/DR question (max 15 words, NO numbers).

Focus on WHY (root cause) OR HOW (improve):

GOOD examples:
- "Why are backups failing and what's the risk to data recovery?"
- "Should we increase backup frequency to reduce potential data loss?"
- "How can we optimize backup strategy for cost vs risk tradeoff?"

Application: {{application_name}}

Return ONLY the question:`;

// =============================================================================
// FALLBACK TEMPLATES (when LLM fails)
// =============================================================================

function getAppInfoFallbackQuestion(data: OperationalAppInfoData): string {
  if (data.critical_incidents && data.critical_incidents > 0) {
    return `Why are critical incidents occurring and what preventive measures should we implement?`;
  }
  return `How should we set SLA targets for this application's criticality level?`;
}

function getMetricsFallbackQuestion(data: OperationalMetricsData): string {
  if (data.total_incidents > 10) {
    return `Why are we experiencing frequent incidents and what proactive monitoring could help?`;
  }
  if (data.mttr_minutes > 30) {
    return `Why is recovery time high and what automation could reduce it?`;
  }
  return `How can we improve operational metrics and reach operational excellence?`;
}

function getTrendsFallbackQuestion(data: OperationalTrendsData): string {
  if (data.monthly_data.length === 0) {
    return `How can we establish operational trend tracking for this application?`;
  }

  // Check for incident spikes
  if (data.monthly_data.length >= 2) {
    const latestMonth = data.monthly_data[data.monthly_data.length - 1]!;
    const prevMonth = data.monthly_data[data.monthly_data.length - 2]!;
    if (latestMonth.incidents > prevMonth.incidents * 1.5) {
      return `Why did incidents spike recently and how can we prevent recurrence?`;
    }
  }

  return `What's driving the operational trend and how can we improve it?`;
}

function getIncidentsFallbackQuestion(data: ProductionIncidentsData): string {
  if (data.p1_critical > 0) {
    return `Why are critical incidents occurring and can chaos engineering help prevent them?`;
  }
  if (data.total_incidents > 10) {
    return `What common patterns exist across incidents that we can address systematically?`;
  }
  return `What proactive measures could reduce our incident count?`;
}

function getUptimeFallbackQuestion(data: UptimeData): string {
  const gap = data.target_sla - data.uptime_percent;

  if (gap > 0) {
    return `Why are we below SLA target and what's the risk of another incident?`;
  }
  if (gap < -0.1) {
    return `Should we commit to a higher SLA tier given our performance buffer?`;
  }
  return `How can we improve uptime and reduce downtime incidents?`;
}

function getMttrMttaFallbackQuestion(data: MttrMttaData): string {
  const mttrTarget = data.mttr_target || 15;

  if (data.mttr_minutes > mttrTarget) {
    return `Why is recovery time above target and what auto-remediation could help?`;
  }
  if (data.mttr_minutes < 10) {
    return `What practices enable our excellent recovery time and can we share them?`;
  }
  return `What automation could further improve our incident response times?`;
}

function getBackupFallbackQuestion(data: BackupStatusData): string {
  if (data.success_rate_percent < 100) {
    return `Why are backups failing and what's our data loss risk?`;
  }
  if (data.backup_frequency.includes("4 hour") || data.backup_frequency.includes("Daily")) {
    return `Should we increase backup frequency to reduce potential data loss?`;
  }
  return `Is our current backup strategy appropriate for our RPO requirements?`;
}

// =============================================================================
// QUESTION GENERATORS
// =============================================================================

export async function generateOperationalAppInfoQuestion(
  data: OperationalAppInfoData
): Promise<string> {
  // Only pass non-numerical context to prevent LLM from including numbers
  const prompt = OPERATIONAL_APP_INFO_PROMPT
    .replace("{{application_name}}", data.application_name || "this application");

  const result = await generateQuestionWithRetry({
    prompt,
    maxTokens: 100,
    temperature: 0.7,
    timeoutMs: 20000,
    fallbackQuestion: getAppInfoFallbackQuestion(data),
    contextLabel: 'OperationalAppInfo',
  });

  const question = result?.trim();
  if (question && question.length > 10 && question.length < 200) {
    return question;
  }

  return getAppInfoFallbackQuestion(data);
}

export async function generateOperationalMetricsQuestion(
  data: OperationalMetricsData
): Promise<string> {
  // Only pass non-numerical context to prevent LLM from including numbers
  const prompt = OPERATIONAL_METRICS_PROMPT
    .replace("{{application_name}}", data.application_name || "this application")
    .replace("{{system_status}}", data.system_status || "unknown");

  const result = await generateQuestionWithRetry({
    prompt,
    maxTokens: 100,
    temperature: 0.7,
    timeoutMs: 20000,
    fallbackQuestion: getMetricsFallbackQuestion(data),
    contextLabel: 'OperationalMetrics',
  });

  const question = result?.trim();
  if (question && question.length > 10 && question.length < 200) {
    return question;
  }

  return getMetricsFallbackQuestion(data);
}

export async function generateOperationalTrendsQuestion(
  data: OperationalTrendsData
): Promise<string> {
  // Only pass non-numerical context to prevent LLM from including numbers
  const prompt = OPERATIONAL_TRENDS_PROMPT
    .replace("{{application_name}}", data.application_name || "this application");

  const result = await generateQuestionWithRetry({
    prompt,
    maxTokens: 100,
    temperature: 0.7,
    timeoutMs: 20000,
    fallbackQuestion: getTrendsFallbackQuestion(data),
    contextLabel: 'OperationalTrends',
  });

  const question = result?.trim();
  if (question && question.length > 10 && question.length < 200) {
    return question;
  }

  return getTrendsFallbackQuestion(data);
}

export async function generateProductionIncidentsQuestion(
  data: ProductionIncidentsData
): Promise<string> {
  // Only pass non-numerical context to prevent LLM from including numbers
  const prompt = PRODUCTION_INCIDENTS_PROMPT
    .replace("{{application_name}}", data.application_name || "this application");

  const result = await generateQuestionWithRetry({
    prompt,
    maxTokens: 100,
    temperature: 0.7,
    timeoutMs: 20000,
    fallbackQuestion: getIncidentsFallbackQuestion(data),
    contextLabel: 'ProductionIncidents',
  });

  const question = result?.trim();
  if (question && question.length > 10 && question.length < 200) {
    return question;
  }

  return getIncidentsFallbackQuestion(data);
}

export async function generateUptimeQuestion(
  data: UptimeData
): Promise<string> {
  // Only pass non-numerical context to prevent LLM from including numbers
  const prompt = UPTIME_PROMPT
    .replace("{{application_name}}", data.application_name || "this application")
    .replace("{{system_status}}", data.system_status || "unknown");

  const result = await generateQuestionWithRetry({
    prompt,
    maxTokens: 100,
    temperature: 0.7,
    timeoutMs: 20000,
    fallbackQuestion: getUptimeFallbackQuestion(data),
    contextLabel: 'Uptime',
  });

  const question = result?.trim();
  if (question && question.length > 10 && question.length < 200) {
    return question;
  }

  return getUptimeFallbackQuestion(data);
}

export async function generateMttrMttaQuestion(
  data: MttrMttaData
): Promise<string> {
  // Only pass non-numerical context to prevent LLM from including numbers
  const prompt = MTTR_MTTA_PROMPT
    .replace("{{application_name}}", data.application_name || "this application");

  const result = await generateQuestionWithRetry({
    prompt,
    maxTokens: 100,
    temperature: 0.7,
    timeoutMs: 20000,
    fallbackQuestion: getMttrMttaFallbackQuestion(data),
    contextLabel: 'MttrMtta',
  });

  const question = result?.trim();
  if (question && question.length > 10 && question.length < 200) {
    return question;
  }

  return getMttrMttaFallbackQuestion(data);
}

export async function generateBackupStatusQuestion(
  data: BackupStatusData
): Promise<string> {
  // Only pass non-numerical context to prevent LLM from including numbers
  const prompt = BACKUP_STATUS_PROMPT
    .replace("{{application_name}}", data.application_name || "this application");

  const result = await generateQuestionWithRetry({
    prompt,
    maxTokens: 100,
    temperature: 0.7,
    timeoutMs: 20000,
    fallbackQuestion: getBackupFallbackQuestion(data),
    contextLabel: 'BackupStatus',
  });

  const question = result?.trim();
  if (question && question.length > 10 && question.length < 200) {
    return question;
  }

  return getBackupFallbackQuestion(data);
}

// =============================================================================
// DATA-DRIVEN CARD-SPECIFIC QUESTION GENERATORS (LLM-GENERATED)
// =============================================================================

/**
 * Extended operational metrics data for data-driven questions
 */
export interface OperationalMetricsExtendedData {
  application_name: string;
  uptime_percent: number;
  total_incidents: number;
  p1_critical: number;
  p2_high: number;
  p3_medium?: number;
  p4_low?: number;
  mttr_minutes: number;
  mtta_minutes: number;
  mttr_target?: number;
  mtta_target?: number;
  sla_target?: number;
  system_status: string;
  total_downtime_hours?: number;
}

/**
 * Extended trends data for chart questions
 */
export interface OperationalTrendsExtendedData extends OperationalTrendsData {
  trend_direction?: "improving" | "degrading" | "stable";
  incident_trend?: "growing" | "reducing" | "stable";
  spike_month?: string;
  spike_incidents?: number;
  uptime_change_pct?: number;
}

/**
 * Suggested questions result with card-specific questions
 * Covers all Operational cards (excluding Application Info)
 */
export interface OperationalCardSuggestedQuestions {
  operational_metrics: string[];      // Main operational metrics card
  operational_chart: string[];        // Operational trends chart
  operational_incidents: string[];    // Production Incidents card
  operational_uptime: string[];       // Uptime card
  operational_mttr_mtta: string[];    // MTTR/MTTA card
  operational_backup: string[];       // Backup Status card
}

const OPERATIONAL_METRICS_CARD_QUESTIONS_PROMPT = `You are an expert at generating specific, data-driven questions about operational metrics.

CRITICAL RULES:
1. Generate EXACTLY 3 questions that reference the ACTUAL NUMBERS from the data below
2. Each question should be SHORT (max 20 words)
3. Questions MUST include specific data values (e.g., "99.5% uptime", "5 P1 incidents", "18min MTTR")
4. Focus on WHY patterns exist and HOW to improve them
5. Use EXACT terminology: "uptime", "P1/critical incidents", "MTTR", "MTTA", "SLA"

## Card Data for {{application_name}}:
- Uptime: {{uptime}}%
- Total Incidents (30d): {{total_incidents}}
- P1 Critical: {{p1_critical}}
- P2 High: {{p2_high}}
- MTTR: {{mttr}} minutes
- MTTA: {{mtta}} minutes
- Status: {{system_status}}
{{additional_context}}

## Question Types (generate based on data patterns):
- If P1 > 0: "Why did we have {{p1}} P1 critical incidents and how can we prevent them?"
- If uptime < 99.9%: "Why is uptime at {{uptime}}% below our SLA target?"
- If MTTR > 15: "Why is MTTR at {{mttr}} minutes exceeding our target?"
- If MTTA > 5: "Why is MTTA at {{mtta}} minutes and how can we improve detection?"
- If incidents > 10: "Why are we seeing {{incidents}} incidents and what's the root cause?"
- If status degraded: "What's causing the {{status}} system status?"

Return ONLY a JSON array of 3 question strings, nothing else:
["Question 1?", "Question 2?", "Question 3?"]`;

const OPERATIONAL_CHART_CARD_QUESTIONS_PROMPT = `You are an expert at generating specific, data-driven questions about operational trends over time.

CRITICAL RULES:
1. Generate EXACTLY 3 questions that reference SPECIFIC months and values from the data
2. Each question should be SHORT (max 25 words)
3. Questions MUST reference actual months and incident counts (e.g., "December", "spike to 15 incidents")
4. Focus on WHY trends/spikes/drops occurred and HOW to improve
5. Use terminology: "uptime", "incidents", "trend", "month", "spike"

## Application: {{application_name}}

## Monthly Data:
{{monthly_data}}

## Trend Summary:
{{trend_summary}}

## Question Types (generate based on data patterns):
- If incident spike: "Why did incidents spike to {{count}} in {{month}}?"
- If incident drop: "What caused the incident reduction in {{month}}?"
- If uptime declining: "Why has uptime declined from {{old}}% to {{new}}%?"
- If uptime improving: "How did we achieve the uptime improvement to {{new}}%?"
- If consistently high incidents: "Why are incident counts consistently high at {{avg}}+ per month?"
- If stable: "How can we maintain this operational stability?"

Return ONLY a JSON array of 3 question strings, nothing else:
["Question 1?", "Question 2?", "Question 3?"]`;

/**
 * Generate LLM-based data-driven suggested questions for Operational Metrics card
 */
export async function generateOperationalMetricsCardQuestions(
  data: OperationalMetricsExtendedData
): Promise<string[]> {
  let additionalContext = '';
  if (data.sla_target !== undefined) {
    additionalContext += `- SLA Target: ${data.sla_target}%\n`;
  }
  if (data.mttr_target !== undefined) {
    additionalContext += `- MTTR Target: ${data.mttr_target} minutes\n`;
  }
  if (data.total_downtime_hours !== undefined && data.total_downtime_hours > 0) {
    additionalContext += `- Total Downtime: ${data.total_downtime_hours} hours\n`;
  }

  const prompt = OPERATIONAL_METRICS_CARD_QUESTIONS_PROMPT
    .replace("{{application_name}}", data.application_name || "Unknown")
    .replace("{{uptime}}", String(data.uptime_percent || 0))
    .replace("{{total_incidents}}", String(data.total_incidents || 0))
    .replace("{{incidents}}", String(data.total_incidents || 0))
    .replace("{{p1_critical}}", String(data.p1_critical || 0))
    .replace("{{p1}}", String(data.p1_critical || 0))
    .replace("{{p2_high}}", String(data.p2_high || 0))
    .replace("{{mttr}}", String(data.mttr_minutes || 0))
    .replace("{{mtta}}", String(data.mtta_minutes || 0))
    .replace("{{system_status}}", data.system_status || "Unknown")
    .replace("{{status}}", data.system_status || "Unknown")
    .replace("{{additional_context}}", additionalContext);

  try {
    const result = await generateQuestionWithRetry({
      prompt,
      maxTokens: 200,
      temperature: 0.7,
      timeoutMs: 15000,
      fallbackQuestion: null,
      contextLabel: 'OperationalMetricsCardQuestions',
    });

    if (result) {
      const jsonMatch = result.match(/\[[\s\S]*\]/);
      if (jsonMatch) {
        const questions = JSON.parse(jsonMatch[0]) as string[];
        if (Array.isArray(questions) && questions.length > 0) {
          console.log(`[OperationalMetricsCardQuestions] LLM generated ${questions.length} questions`);
          return questions.slice(0, 3);
        }
      }
    }
  } catch (error: any) {
    console.error(`[OperationalMetricsCardQuestions] LLM failed: ${error.message}`);
  }

  return generateOperationalMetricsCardQuestionsFallback(data);
}

function generateOperationalMetricsCardQuestionsFallback(data: OperationalMetricsExtendedData): string[] {
  const questions: string[] = [];

  if (data.p1_critical > 0) {
    questions.push(`Why did we have ${data.p1_critical} P1 critical incident${data.p1_critical > 1 ? 's' : ''} and how can we prevent them?`);
  }

  if (data.uptime_percent < 99.9 && questions.length < 3) {
    questions.push(`Why is uptime at ${data.uptime_percent}% below our target?`);
  }

  const mttrTarget = data.mttr_target || 15;
  if (data.mttr_minutes > mttrTarget && questions.length < 3) {
    questions.push(`Why is MTTR at ${data.mttr_minutes} minutes exceeding our ${mttrTarget}min target?`);
  }

  if (data.total_incidents > 10 && questions.length < 3) {
    questions.push(`Why are we seeing ${data.total_incidents} incidents and what's the common root cause?`);
  }

  if (questions.length === 0) {
    questions.push(`How can we improve operational metrics and reach operational excellence?`);
  }

  return questions.slice(0, 3);
}

/**
 * Generate LLM-based data-driven suggested questions for Operational Chart card
 */
export async function generateOperationalChartCardQuestions(
  data: OperationalTrendsExtendedData
): Promise<string[]> {
  if (!data.monthly_data || data.monthly_data.length === 0) {
    return ["What strategies can improve operational stability?"];
  }

  const monthlyDataStr = data.monthly_data.map(m =>
    `${m.month}: Uptime=${m.uptime}%, Incidents=${m.incidents}`
  ).join('\n');

  const firstMonth = data.monthly_data[0];
  const lastMonth = data.monthly_data[data.monthly_data.length - 1];
  let trendSummary = '';

  if (firstMonth && lastMonth) {
    const uptimeChange = lastMonth.uptime - firstMonth.uptime;
    const incidentChange = lastMonth.incidents - firstMonth.incidents;

    if (uptimeChange > 0.1) {
      trendSummary = `Uptime Trend: IMPROVING - from ${firstMonth.uptime}% to ${lastMonth.uptime}%`;
    } else if (uptimeChange < -0.1) {
      trendSummary = `Uptime Trend: DECLINING - from ${firstMonth.uptime}% to ${lastMonth.uptime}%`;
    } else {
      trendSummary = `Uptime Trend: STABLE - around ${lastMonth.uptime}%`;
    }

    if (incidentChange > 2) {
      trendSummary += `\nIncident Trend: GROWING - from ${firstMonth.incidents} to ${lastMonth.incidents}`;
    } else if (incidentChange < -2) {
      trendSummary += `\nIncident Trend: REDUCING - from ${firstMonth.incidents} to ${lastMonth.incidents}`;
    }

    // Detect spikes
    const avgIncidents = data.monthly_data.reduce((sum, m) => sum + m.incidents, 0) / data.monthly_data.length;
    for (const month of data.monthly_data) {
      if (month.incidents > avgIncidents * 1.5) {
        trendSummary += `\nSpike in ${month.month}: ${month.incidents} incidents`;
        break;
      }
    }
  }

  const prompt = OPERATIONAL_CHART_CARD_QUESTIONS_PROMPT
    .replace("{{application_name}}", data.application_name || "Unknown")
    .replace("{{monthly_data}}", monthlyDataStr)
    .replace("{{trend_summary}}", trendSummary);

  try {
    const result = await generateQuestionWithRetry({
      prompt,
      maxTokens: 250,
      temperature: 0.7,
      timeoutMs: 15000,
      fallbackQuestion: null,
      contextLabel: 'OperationalChartCardQuestions',
    });

    if (result) {
      const jsonMatch = result.match(/\[[\s\S]*\]/);
      if (jsonMatch) {
        const questions = JSON.parse(jsonMatch[0]) as string[];
        if (Array.isArray(questions) && questions.length > 0) {
          console.log(`[OperationalChartCardQuestions] LLM generated ${questions.length} questions`);
          return questions.slice(0, 3);
        }
      }
    }
  } catch (error: any) {
    console.error(`[OperationalChartCardQuestions] LLM failed: ${error.message}`);
  }

  return generateOperationalChartCardQuestionsFallback(data);
}

function generateOperationalChartCardQuestionsFallback(data: OperationalTrendsExtendedData): string[] {
  const questions: string[] = [];

  if (data.monthly_data.length >= 2) {
    const firstMonth = data.monthly_data[0];
    const lastMonth = data.monthly_data[data.monthly_data.length - 1];
    if (firstMonth && lastMonth) {
      const incidentChange = lastMonth.incidents - firstMonth.incidents;
      if (incidentChange > 2) {
        questions.push(`Why have incidents grown from ${firstMonth.incidents} to ${lastMonth.incidents}?`);
      } else if (incidentChange < -2) {
        questions.push(`How did we reduce incidents from ${firstMonth.incidents} to ${lastMonth.incidents}?`);
      }
    }
  }

  if (data.spike_month && questions.length < 3) {
    questions.push(`What caused the incident spike in ${data.spike_month}?`);
  }

  if (questions.length === 0) {
    questions.push(`What's driving the operational trend and how can we improve?`);
  }

  return questions.slice(0, 3);
}

/**
 * Generate all LLM-based suggested questions for all operational cards
 * (excluding Application Info card)
 */
export async function generateAllOperationalCardQuestions(
  metricsData: OperationalMetricsExtendedData,
  trendsData?: OperationalTrendsExtendedData,
  incidentsData?: ProductionIncidentsData,
  uptimeData?: UptimeData,
  mttrMttaData?: MttrMttaData,
  backupData?: BackupStatusData
): Promise<OperationalCardSuggestedQuestions> {
  // Generate questions for all 6 operational cards in parallel
  const [
    metricsQuestions,
    chartQuestions,
    incidentsQuestions,
    uptimeQuestions,
    mttrMttaQuestions,
    backupQuestions,
  ] = await Promise.all([
    // 1. Operational Metrics card
    generateOperationalMetricsCardQuestions(metricsData),
    // 2. Operational Trends chart
    trendsData
      ? generateOperationalChartCardQuestions(trendsData)
      : Promise.resolve(["How can we improve operational stability?"]),
    // 3. Production Incidents card
    incidentsData
      ? generateOperationalIncidentsCardQuestions(incidentsData)
      : Promise.resolve(["What proactive measures could reduce incident count?"]),
    // 4. Uptime card
    uptimeData
      ? generateOperationalUptimeCardQuestions(uptimeData)
      : Promise.resolve(["How can we improve uptime to meet SLA commitments?"]),
    // 5. MTTR/MTTA card
    mttrMttaData
      ? generateOperationalMttrMttaCardQuestions(mttrMttaData)
      : Promise.resolve(["What automation could improve incident response times?"]),
    // 6. Backup Status card
    backupData
      ? generateOperationalBackupCardQuestions(backupData)
      : Promise.resolve(["Is our backup strategy appropriate for RPO requirements?"]),
  ]);

  return {
    operational_metrics: metricsQuestions,
    operational_chart: chartQuestions,
    operational_incidents: incidentsQuestions,
    operational_uptime: uptimeQuestions,
    operational_mttr_mtta: mttrMttaQuestions,
    operational_backup: backupQuestions,
  };
}

// =============================================================================
// CARD-SPECIFIC QUESTION GENERATORS (3 questions per card)
// =============================================================================

/**
 * Generate 3 data-driven questions for Production Incidents card
 */
async function generateOperationalIncidentsCardQuestions(data: ProductionIncidentsData): Promise<string[]> {
  const prompt = `You are an expert at generating specific, data-driven questions about production incidents.

CRITICAL RULES:
1. Generate EXACTLY 3 questions that reference the ACTUAL DATA
2. Each question should be SHORT (max 20 words)
3. Focus on WHY incidents occur and HOW to prevent them
4. Reference specific incident counts and severity

## Application: ${data.application_name}

## Incident Data:
- Total Incidents: ${data.total_incidents}
- P1 Critical: ${data.p1_critical}
- P2 High: ${data.p2_high}
- P3 Medium: ${data.p3_medium}
- P4 Low: ${data.p4_low}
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
      contextLabel: 'OperationalIncidentsCardQuestions',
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
    console.error(`[OperationalIncidentsCardQuestions] LLM failed: ${error.message}`);
  }

  // Fallback questions
  const questions: string[] = [];
  if (data.p1_critical > 0) {
    questions.push(`Why did we have ${data.p1_critical} P1 critical incident${data.p1_critical > 1 ? 's' : ''} and how can we prevent them?`);
  }
  if (data.total_incidents > 5) {
    questions.push(`What patterns exist across the ${data.total_incidents} incidents we can address?`);
  }
  questions.push(`What proactive monitoring could help prevent future incidents?`);
  return questions.slice(0, 3);
}

/**
 * Generate 3 data-driven questions for Uptime card
 */
async function generateOperationalUptimeCardQuestions(data: UptimeData): Promise<string[]> {
  const gap = data.target_sla - data.uptime_percent;

  const prompt = `You are an expert at generating specific, data-driven questions about system uptime.

CRITICAL RULES:
1. Generate EXACTLY 3 questions that reference the ACTUAL DATA
2. Each question should be SHORT (max 20 words)
3. Focus on WHY uptime is at this level and HOW to improve
4. Reference specific uptime percentages and SLA targets

## Application: ${data.application_name}

## Uptime Data:
- Current Uptime: ${data.uptime_percent}%
- SLA Target: ${data.target_sla}%
- Gap to Target: ${gap > 0 ? gap.toFixed(2) + '% below' : 'Meeting/exceeding target'}
- Total Downtime: ${data.total_downtime_hours} hours
- System Status: ${data.system_status}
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
      contextLabel: 'OperationalUptimeCardQuestions',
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
    console.error(`[OperationalUptimeCardQuestions] LLM failed: ${error.message}`);
  }

  // Fallback questions
  const questions: string[] = [];
  if (gap > 0) {
    questions.push(`Why is uptime at ${data.uptime_percent}% below our ${data.target_sla}% SLA target?`);
    questions.push(`What caused the ${data.total_downtime_hours} hours of downtime?`);
  } else {
    questions.push(`How can we maintain uptime above ${data.target_sla}% target?`);
    questions.push(`Should we commit to a higher SLA given our ${data.uptime_percent}% performance?`);
  }
  questions.push(`What proactive measures can prevent future downtime?`);
  return questions.slice(0, 3);
}

/**
 * Generate 3 data-driven questions for MTTR/MTTA card
 */
async function generateOperationalMttrMttaCardQuestions(data: MttrMttaData): Promise<string[]> {
  const mttrTarget = data.mttr_target || 15;
  const mttaTarget = data.mtta_target || 5;

  const prompt = `You are an expert at generating specific, data-driven questions about incident response times.

CRITICAL RULES:
1. Generate EXACTLY 3 questions that reference the ACTUAL DATA
2. Each question should be SHORT (max 20 words)
3. Focus on WHY response times are at this level and HOW to improve
4. Reference specific MTTR/MTTA values

## Application: ${data.application_name}

## Response Time Data:
- MTTR (Mean Time to Recovery): ${data.mttr_minutes} minutes (Target: ${mttrTarget} min)
- MTTA (Mean Time to Acknowledge): ${data.mtta_minutes} minutes (Target: ${mttaTarget} min)
- MTTR Status: ${data.mttr_minutes > mttrTarget ? 'Above target' : 'Meeting target'}
- MTTA Status: ${data.mtta_minutes > mttaTarget ? 'Above target' : 'Meeting target'}
- Overall Status: ${data.badge_status}

Return ONLY a JSON array of 3 question strings:
["Question 1?", "Question 2?", "Question 3?"]`;

  try {
    const result = await generateQuestionWithRetry({
      prompt,
      maxTokens: 200,
      temperature: 0.7,
      timeoutMs: 15000,
      fallbackQuestion: null,
      contextLabel: 'OperationalMttrMttaCardQuestions',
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
    console.error(`[OperationalMttrMttaCardQuestions] LLM failed: ${error.message}`);
  }

  // Fallback questions
  const questions: string[] = [];
  if (data.mttr_minutes > mttrTarget) {
    questions.push(`Why is MTTR at ${data.mttr_minutes} minutes exceeding our ${mttrTarget} min target?`);
  }
  if (data.mtta_minutes > mttaTarget) {
    questions.push(`How can we reduce MTTA from ${data.mtta_minutes} to under ${mttaTarget} minutes?`);
  }
  questions.push(`What automation could improve incident response times?`);
  if (questions.length < 3) {
    questions.push(`What practices enable our current response time performance?`);
  }
  return questions.slice(0, 3);
}

/**
 * Generate 3 data-driven questions for Backup Status card
 */
async function generateOperationalBackupCardQuestions(data: BackupStatusData): Promise<string[]> {
  const prompt = `You are an expert at generating specific, data-driven questions about backup and disaster recovery.

CRITICAL RULES:
1. Generate EXACTLY 3 questions that reference the ACTUAL DATA
2. Each question should be SHORT (max 20 words)
3. Focus on WHY backup status is at this level and HOW to improve
4. Reference specific backup metrics

## Application: ${data.application_name}

## Backup Data:
- Last Backup: ${data.last_backup}
- Backup Frequency: ${data.backup_frequency}
- Success Rate: ${data.success_rate_percent}%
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
      contextLabel: 'OperationalBackupCardQuestions',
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
    console.error(`[OperationalBackupCardQuestions] LLM failed: ${error.message}`);
  }

  // Fallback questions
  const questions: string[] = [];
  if (data.success_rate_percent < 100) {
    questions.push(`Why is backup success rate at ${data.success_rate_percent}% and what's causing failures?`);
  }
  questions.push(`Is the ${data.backup_frequency} backup frequency appropriate for our RPO?`);
  questions.push(`What's our data loss risk if the last backup was ${data.last_backup}?`);
  return questions.slice(0, 3);
}
