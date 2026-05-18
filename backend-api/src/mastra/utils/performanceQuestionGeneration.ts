/**
 * Performance Metrics Question Generation
 *
 * Generates contextual questions for performance metrics cards based on live data.
 * Uses few-shot prompting to create meaningful, actionable questions.
 *
 * Updated: 2026-01-05 - Added timeout and retry logic (P1 Fix #5)
 */

import { generateQuestionWithRetry } from "./questionGenerationHelper";

// Type definitions for performance data
export interface PerformanceAppInfoData {
  applicationName: string;
  applicationOwner: string;
  businessOwner: string;
  businessCriticality: string;
  dataClassification: string;
  installStatus: string;
  dataHosting: string;
  // Correlated performance metrics for context
  p95LatencyMs: number | null;
  statusColor: string;
  statusValue: string;
}

export interface PerformanceMetricsCardData {
  applicationName: string;
  p95LatencyMs: number | null;
  avgPageLoadMs: number | null;
  statusValue: string;
  statusColor: string;
  trendDirection: string;
  isLiveData: boolean;
}

export interface PerformanceTrendData {
  applicationName: string;
  trendPoints: Array<{ label: string; value: number }>;
  aggregationType: 'daily' | 'weekly' | 'monthly';
  totalDays: number;
  avgLatency: number;
  minLatency: number;
  maxLatency: number;
  trendDirection: string;
}

export interface PagePerformanceData {
  applicationName: string;
  topPages: Array<{ name: string; latencyMs: number }>;
  bottomPages: Array<{ name: string; latencyMs: number }>;
  avgLatency: number;
}

export interface ServicePerformanceData {
  applicationName: string;
  topServices: Array<{ name: string; latencyMs: number }>;
  bottomServices: Array<{ name: string; latencyMs: number }>;
  avgLatency: number;
}

// ============================================================================
// Performance App Info Question Generator
// ============================================================================

const PERFORMANCE_APP_INFO_PROMPT = `You are an expert at generating specific, data-driven questions about application performance.

IMPORTANT RULES:
1. Generate a question SPECIFIC to the application's criticality and performance status
2. Keep the question SHORT (max 25 words)
3. Focus on WHY - root cause analysis connecting business criticality to performance state
4. Use EXACT terminology: "business-critical", "P95 latency", "degraded", "critical status"

## Generate a SPECIFIC question based on the data:

If CRITICAL criticality + DEGRADED/CRITICAL status: Ask WHY a critical app has performance issues
If CRITICAL criticality + HEALTHY status: Ask HOW to maintain performance for this critical app
If DEGRADED status: Ask WHY performance is degraded and what's causing it
If CRITICAL status (red): Ask WHY performance reached critical status

## Examples of GOOD specific questions:
- "Why is this business-critical application showing degraded performance status?"
- "What's causing this high-priority application to have critical latency levels?"
- "How is this critical application maintaining excellent performance - what practices work?"

## BAD questions (too generic):
- "How can we improve performance?" (not specific to criticality or status)

Generate ONE specific question based on the application data below.
`;

export async function generatePerformanceAppInfoQuestion(data: PerformanceAppInfoData): Promise<string> {
  const prompt = PERFORMANCE_APP_INFO_PROMPT + JSON.stringify(data);

  const result = await generateQuestionWithRetry({
    prompt,
    maxTokens: 100,
    temperature: 0.7,
    timeoutMs: 20000,
    fallbackQuestion: getFallbackPerformanceAppInfoQuestion(data),
    contextLabel: 'PerformanceAppInfo',
  });

  const question = result?.trim().replace(/^["']|["']$/g, '');
  if (question && question.length > 10 && question.length < 200) {
    return question;
  }

  return getFallbackPerformanceAppInfoQuestion(data);
}

function getFallbackPerformanceAppInfoQuestion(data: PerformanceAppInfoData): string {
  const isCritical = data.businessCriticality?.toUpperCase().includes('CRITICAL');
  const isDegraded = data.statusValue === 'DEGRADED' || data.statusColor === 'Yellow';
  const isCriticalStatus = data.statusValue === 'CRITICAL' || data.statusColor === 'Red';

  if (isCritical && (isDegraded || isCriticalStatus)) {
    return `Why is this business-critical application experiencing performance issues?`;
  }
  if (isCriticalStatus) {
    return `What immediate actions can improve this application's critical performance status?`;
  }
  return `How should we prioritize performance improvements for this application?`;
}

// ============================================================================
// Performance Metrics Question Generator
// ============================================================================

const PERFORMANCE_METRICS_PROMPT = `You are an expert at generating specific, data-driven questions about performance metrics.

IMPORTANT RULES:
1. Generate a question SPECIFIC to the actual performance status and trend in the data
2. Keep the question SHORT (max 25 words)
3. Focus on WHY - root cause analysis for the specific performance state
4. Use EXACT terminology: "P95 latency", "page load time", "response time", "degraded", "critical"

## Generate a SPECIFIC question based on the data pattern:

If statusValue is "CRITICAL" (red): Ask WHY performance reached critical levels
If statusValue is "DEGRADED" (yellow): Ask WHY performance is degraded
If trendDirection is "Increasing": Ask WHY latency is trending upward
If trendDirection is "Decreasing" and status is good: Ask HOW to sustain the improvement
If status is healthy: Ask HOW to maintain this performance level

## Examples of GOOD specific questions:
- "Why has P95 latency reached critical status and what services are contributing?"
- "What's causing the degraded performance status and which endpoints are slowest?"
- "Why is response time trending upward despite no significant traffic changes?"

## BAD questions (too generic):
- "How can we improve performance?" (not specific to status or trend)

Generate ONE specific question based on the metrics data below.
`;

export async function generatePerformanceMetricsQuestion(data: PerformanceMetricsCardData): Promise<string> {
  const prompt = PERFORMANCE_METRICS_PROMPT + JSON.stringify(data);

  const result = await generateQuestionWithRetry({
    prompt,
    maxTokens: 100,
    temperature: 0.7,
    timeoutMs: 20000,
    fallbackQuestion: getFallbackPerformanceMetricsQuestion(data),
    contextLabel: 'PerformanceMetrics',
  });

  const question = result?.trim().replace(/^["']|["']$/g, '');
  if (question && question.length > 10 && question.length < 200) {
    return question;
  }

  return getFallbackPerformanceMetricsQuestion(data);
}

function getFallbackPerformanceMetricsQuestion(data: PerformanceMetricsCardData): string {
  if (data.statusValue === 'CRITICAL' || data.statusColor === 'Red') {
    return `Why is performance at critical status and what immediate actions can help?`;
  }
  if (data.trendDirection === 'Increasing') {
    return `Why is response time trending upward and how can we reverse it?`;
  }
  if (data.statusValue === 'DEGRADED') {
    return `What's causing the degraded performance and how can we improve it?`;
  }
  return `How can we further optimize performance to meet our targets?`;
}

// ============================================================================
// Performance Trend Question Generator (Analyzes full trend pattern)
// ============================================================================

const PERFORMANCE_TREND_PROMPT = `You are an expert at generating specific, data-driven questions about performance trends over time.

IMPORTANT RULES:
1. Generate a question SPECIFIC to the trend pattern - reference specific time periods when anomalies occur
2. Keep the question SHORT (max 30 words)
3. Focus on WHY - root cause analysis for the specific pattern observed
4. Use EXACT terminology: "latency", "response time", "spike", "degradation", "improvement"

## Generate a SPECIFIC question based on the pattern:

CRITICAL: If there's a SPIKE in a specific period, ask WHY that period had a spike
CRITICAL: If there's a significant DROP, ask WHAT caused the improvement
If performance is volatile (high variation): Ask WHY performance is inconsistent
If trend is upward (worsening): Ask WHY latency is increasing over time
If trend is downward (improving): Ask HOW to sustain the improvement
If trend is flat: Ask WHY performance hasn't improved despite efforts

## Examples of GOOD specific questions (reference actual patterns):
- "Why did latency spike during [specific period] compared to the baseline?"
- "What caused the performance improvement in the second half of the period?"
- "Why is response time volatile with frequent spikes and dips?"
- "Why has latency trended upward over the past [X] days?"

## BAD questions (too generic):
- "Why is the trend this way?" (doesn't reference specific patterns)
- "How can we improve?" (doesn't identify the specific issue)

Generate ONE specific question that references the actual trend pattern from the data.
`;

export async function generatePerformanceTrendQuestion(data: PerformanceTrendData): Promise<string> {
  // Calculate comprehensive trend analysis
  const values = data.trendPoints.map(p => p.value).filter(v => v > 0);

  // Calculate volatility
  const avgValue = values.length > 0 ? values.reduce((a, b) => a + b, 0) / values.length : 0;
  const variance = values.length > 0
    ? values.reduce((sum, v) => sum + Math.pow(v - avgValue, 2), 0) / values.length
    : 0;
  const stdDev = Math.sqrt(variance);
  const coefficientOfVariation = avgValue > 0 ? Math.round((stdDev / avgValue) * 100) : 0;
  const isVolatile = coefficientOfVariation > 25;

  // Calculate first half vs second half trend
  const halfLength = Math.floor(values.length / 2);
  const firstHalf = values.slice(0, halfLength);
  const secondHalf = values.slice(halfLength);
  const firstHalfAvg = firstHalf.length > 0 ? firstHalf.reduce((a, b) => a + b, 0) / firstHalf.length : 0;
  const secondHalfAvg = secondHalf.length > 0 ? secondHalf.reduce((a, b) => a + b, 0) / secondHalf.length : 0;
  const trendChangePct = firstHalfAvg > 0 ? Math.round(((secondHalfAvg - firstHalfAvg) / firstHalfAvg) * 100) : 0;

  const prompt = PERFORMANCE_TREND_PROMPT + JSON.stringify({
    aggregationType: data.aggregationType,
    totalDays: data.totalDays,
    trendDirection: data.trendDirection,
    isVolatile,
    trendChangePct,
  });

  const result = await generateQuestionWithRetry({
    prompt,
    maxTokens: 120,
    temperature: 0.7,
    timeoutMs: 20000,
    fallbackQuestion: getFallbackPerformanceTrendQuestion({ trendChangePct, isVolatile }),
    contextLabel: 'PerformanceTrend',
  });

  const question = result?.trim().replace(/^["']|["']$/g, '');
  if (question && question.length > 10 && question.length < 200) {
    return question;
  }

  return getFallbackPerformanceTrendQuestion({ trendChangePct, isVolatile });
}

interface TrendAnalysis {
  trendChangePct: number;
  isVolatile: boolean;
}

function getFallbackPerformanceTrendQuestion(analysis: TrendAnalysis): string {
  if (analysis.isVolatile) {
    return `What's causing the performance volatility and how can we stabilize it?`;
  }
  if (analysis.trendChangePct > 15) {
    return `Why is response time trending upward and how can we reverse it?`;
  }
  if (analysis.trendChangePct < -15) {
    return `How can we sustain this performance improvement trend?`;
  }
  return `How can we optimize performance to meet our latency targets?`;
}

// ============================================================================
// Page Performance Question Generator
// ============================================================================

const PAGE_PERFORMANCE_PROMPT = `You are an expert at generating crisp, actionable questions about page performance.

IMPORTANT RULES:
1. DO NOT repeat any numbers - the user can already see them on the card
2. Keep the question SHORT (max 20 words)
3. Focus on ONE of these two categories:
   - WHY: Root cause analysis (why are certain pages slow?)
   - HOW: Improvement strategy (how can we optimize slow pages?)

## Examples of GOOD questions (notice: NO numbers, very crisp):

WHY-focused questions:
- "Why is there such a large gap between our fastest and slowest pages?"
- "What's causing certain pages to underperform compared to others?"

HOW-focused questions:
- "How can we optimize our slowest pages to match our best performers?"
- "What common optimization would improve our slowest pages?"

## BAD questions (DO NOT generate like these - they repeat numbers):
- "Opportunity Pipeline takes 1,245ms vs Home Dashboard at 142ms..." (repeats numbers)
- "Our slowest page is 8x slower than the fastest..." (repeats numbers)

Now generate ONE crisp question (max 20 words). Choose WHY or HOW based on relevance.
`;

export async function generatePagePerformanceQuestion(data: PagePerformanceData): Promise<string> {
  const prompt = PAGE_PERFORMANCE_PROMPT + JSON.stringify({
    applicationName: data.applicationName,
    hasPerformanceGap: data.bottomPages[0] && data.topPages[0],
  });

  const result = await generateQuestionWithRetry({
    prompt,
    maxTokens: 100,
    temperature: 0.7,
    timeoutMs: 20000,
    fallbackQuestion: getFallbackPagePerformanceQuestion(data),
    contextLabel: 'PagePerformance',
  });

  const question = result?.trim().replace(/^["']|["']$/g, '');
  if (question && question.length > 10 && question.length < 200) {
    return question;
  }

  return getFallbackPagePerformanceQuestion(data);
}

function getFallbackPagePerformanceQuestion(data: PagePerformanceData): string {
  const worstPage = data.bottomPages[0];
  if (worstPage && worstPage.latencyMs > 1000) {
    return `Why are certain pages significantly slower and how can we optimize them?`;
  }
  return `How can we optimize our slowest pages to match our best performers?`;
}

// ============================================================================
// Service Performance Question Generator
// ============================================================================

const SERVICE_PERFORMANCE_PROMPT = `You are an expert at generating crisp, actionable questions about service performance.

IMPORTANT RULES:
1. DO NOT repeat any numbers - the user can already see them on the card
2. Keep the question SHORT (max 20 words)
3. Focus on ONE of these two categories:
   - WHY: Root cause analysis (why are certain services slow?)
   - HOW: Improvement strategy (how can we optimize slow services?)

## Examples of GOOD questions (notice: NO numbers, very crisp):

WHY-focused questions:
- "Why do our slowest services have such a large gap from our best performers?"
- "What common bottleneck might our slowest services share?"

HOW-focused questions:
- "How can we optimize our slowest services to improve overall performance?"
- "What architectural improvements would help our underperforming services?"

## BAD questions (DO NOT generate like these - they repeat numbers):
- "Data Export Service at 3,421ms is 76x slower than Auth API at 45ms..." (repeats numbers)
- "Batch Processing takes 2,156ms..." (repeats numbers)

Now generate ONE crisp question (max 20 words). Choose WHY or HOW based on relevance.
`;

export async function generateServicePerformanceQuestion(data: ServicePerformanceData): Promise<string> {
  const prompt = SERVICE_PERFORMANCE_PROMPT + JSON.stringify({
    applicationName: data.applicationName,
    hasPerformanceGap: data.bottomServices[0] && data.topServices[0],
  });

  const result = await generateQuestionWithRetry({
    prompt,
    maxTokens: 100,
    temperature: 0.7,
    timeoutMs: 20000,
    fallbackQuestion: getFallbackServicePerformanceQuestion(data),
    contextLabel: 'ServicePerformance',
  });

  const question = result?.trim().replace(/^["']|["']$/g, '');
  if (question && question.length > 10 && question.length < 200) {
    return question;
  }

  return getFallbackServicePerformanceQuestion(data);
}

function getFallbackServicePerformanceQuestion(data: ServicePerformanceData): string {
  const worstService = data.bottomServices[0];
  if (worstService && worstService.latencyMs > 2000) {
    return `Why are certain services significantly slower and what optimization can help?`;
  }
  return `How can we reduce the gap between our fastest and slowest services?`;
}

// =============================================================================
// DATA-DRIVEN CARD-SPECIFIC QUESTION GENERATORS (LLM-GENERATED)
// =============================================================================

/**
 * Extended performance metrics data for data-driven questions
 */
export interface PerformanceMetricsExtendedData {
  application_name: string;
  p95_latency_ms: number | null;
  avg_latency_ms?: number | null;
  avg_page_load_ms: number | null;
  status_value: string;
  status_color: string;
  trend_direction: string;
  is_live_data: boolean;
  // SLA context
  sla_target_ms?: number;
  sla_breach?: boolean;
  // Comparison
  week_over_week_change_pct?: number;
}

/**
 * Extended trend data for chart questions
 */
export interface PerformanceTrendExtendedData extends PerformanceTrendData {
  spike_period?: string;
  spike_value?: number;
  drop_period?: string;
  drop_value?: number;
  is_volatile?: boolean;
  trend_change_pct?: number;
}

/**
 * Suggested questions result with card-specific questions
 */
export interface PerformanceCardSuggestedQuestions {
  performance_metrics: string[];
  performance_chart: string[];
}

const PERFORMANCE_METRICS_CARD_QUESTIONS_PROMPT = `You are an expert at generating specific, data-driven questions about application performance metrics.

CRITICAL RULES:
1. Generate EXACTLY 3 questions that reference the ACTUAL NUMBERS from the data below
2. Each question should be SHORT (max 20 words)
3. Questions MUST include specific data values (e.g., "P95 latency of 450ms", "page load of 1.2s")
4. Focus on WHY patterns exist and HOW to improve them
5. Use EXACT terminology: "P95 latency", "page load time", "response time", "degraded", "critical"

## Card Data for {{application_name}}:
- P95 Latency: {{p95_latency}}ms
- Avg Page Load: {{page_load}}ms
- Status: {{status_value}} ({{status_color}})
- Trend: {{trend_direction}}
{{additional_context}}

## Question Types (generate based on data patterns):
- If status is CRITICAL: "Why has P95 latency reached {{latency}}ms critical status?"
- If status is DEGRADED: "What's causing the degraded performance at {{latency}}ms?"
- If trend increasing: "Why is latency trending upward from {{old}} to {{new}}ms?"
- If trend decreasing: "How can we sustain the latency improvement to {{new}}ms?"
- If page load > 3s: "Why is page load time at {{page_load}}ms exceeding target?"
- If SLA breach: "Why are we breaching the {{sla}}ms SLA target?"

Return ONLY a JSON array of 3 question strings, nothing else:
["Question 1?", "Question 2?", "Question 3?"]`;

const PERFORMANCE_CHART_CARD_QUESTIONS_PROMPT = `You are an expert at generating specific, data-driven questions about performance trends over time.

CRITICAL RULES:
1. Generate EXACTLY 3 questions that reference SPECIFIC time periods and values from the data
2. Each question should be SHORT (max 25 words)
3. Questions MUST reference actual dates/periods and latency values (e.g., "Jan 15", "spike to 800ms")
4. Focus on WHY trends/spikes/drops occurred and HOW to improve
5. Use terminology: "latency", "response time", "spike", "trend", "P95"

## Application: {{application_name}}

## Trend Data ({{aggregation_type}}):
{{trend_data}}

## Trend Summary:
{{trend_summary}}

## Question Types (generate based on data patterns):
- If spike detected: "Why did latency spike to {{spike_value}}ms on {{spike_period}}?"
- If drop detected: "What caused the improvement to {{drop_value}}ms on {{drop_period}}?"
- If volatile: "Why is latency volatile ranging from {{min}}ms to {{max}}ms?"
- If upward trend: "Why has latency increased {{pct}}% over this period?"
- If downward trend: "How can we sustain this {{pct}}% latency improvement?"
- If stable: "How can we maintain this consistent performance?"

Return ONLY a JSON array of 3 question strings, nothing else:
["Question 1?", "Question 2?", "Question 3?"]`;

/**
 * Generate LLM-based data-driven suggested questions for Performance Metrics card
 */
export async function generatePerformanceMetricsCardQuestions(
  data: PerformanceMetricsExtendedData
): Promise<string[]> {
  // Determine the best available latency value
  const hasP95Latency = data.p95_latency_ms && data.p95_latency_ms > 0;
  const hasPageLoad = data.avg_page_load_ms && data.avg_page_load_ms > 0;
  const effectiveLatency = hasP95Latency ? data.p95_latency_ms : (hasPageLoad ? data.avg_page_load_ms : null);

  let additionalContext = '';
  if (data.sla_target_ms !== undefined) {
    additionalContext += `- SLA Target: ${data.sla_target_ms}ms\n`;
  }
  if (data.sla_breach) {
    additionalContext += `- SLA Breach: YES\n`;
  }
  if (data.week_over_week_change_pct !== undefined) {
    additionalContext += `- Week-over-Week Change: ${data.week_over_week_change_pct}%\n`;
  }
  // Add note if no latency data available
  if (!effectiveLatency) {
    additionalContext += `- Note: No latency data available - focus on status and general performance questions\n`;
  }

  const prompt = PERFORMANCE_METRICS_CARD_QUESTIONS_PROMPT
    .replace("{{application_name}}", data.application_name || "Unknown")
    .replace("{{p95_latency}}", effectiveLatency ? String(effectiveLatency) : "N/A")
    .replace("{{latency}}", effectiveLatency ? String(effectiveLatency) : "N/A")
    .replace("{{page_load}}", hasPageLoad ? String(data.avg_page_load_ms) : "N/A")
    .replace("{{status_value}}", data.status_value || "Unknown")
    .replace("{{status_color}}", data.status_color || "Unknown")
    .replace("{{trend_direction}}", data.trend_direction || "stable")
    .replace("{{additional_context}}", additionalContext)
    .replace("{{sla}}", String(data.sla_target_ms || 0));

  try {
    const result = await generateQuestionWithRetry({
      prompt,
      maxTokens: 200,
      temperature: 0.7,
      timeoutMs: 15000,
      fallbackQuestion: null,
      contextLabel: 'PerformanceMetricsCardQuestions',
    });

    if (result) {
      const jsonMatch = result.match(/\[[\s\S]*\]/);
      if (jsonMatch) {
        const questions = JSON.parse(jsonMatch[0]) as string[];
        if (Array.isArray(questions) && questions.length > 0) {
          console.log(`[PerformanceMetricsCardQuestions] LLM generated ${questions.length} questions`);
          return questions.slice(0, 3);
        }
      }
    }
  } catch (error: any) {
    console.error(`[PerformanceMetricsCardQuestions] LLM failed: ${error.message}`);
  }

  return generatePerformanceMetricsCardQuestionsFallback(data);
}

function generatePerformanceMetricsCardQuestionsFallback(data: PerformanceMetricsExtendedData): string[] {
  const questions: string[] = [];

  // Use the available latency value - prefer p95_latency_ms, fallback to avg_page_load_ms
  const latencyValue = (data.p95_latency_ms && data.p95_latency_ms > 0)
    ? data.p95_latency_ms
    : (data.avg_page_load_ms && data.avg_page_load_ms > 0)
      ? data.avg_page_load_ms
      : null;

  const latencyLabel = (data.p95_latency_ms && data.p95_latency_ms > 0)
    ? "P95 latency"
    : (data.avg_page_load_ms && data.avg_page_load_ms > 0)
      ? "page load time"
      : null;

  if (data.status_value === 'CRITICAL' || data.status_color === 'Red') {
    if (latencyValue && latencyLabel) {
      questions.push(`Why has ${latencyLabel} reached ${latencyValue}ms critical status?`);
    } else {
      questions.push(`What's causing the critical performance status?`);
    }
  } else if (data.status_value === 'DEGRADED' || data.status_color === 'Yellow') {
    if (latencyValue && latencyLabel) {
      questions.push(`What's causing the degraded performance at ${latencyValue}ms?`);
    } else {
      questions.push(`What's causing the degraded performance status?`);
    }
  }

  if (data.trend_direction === 'Increasing' && questions.length < 3) {
    questions.push(`Why is latency trending upward and what services are contributing?`);
  }

  if (data.avg_page_load_ms && data.avg_page_load_ms > 3000 && questions.length < 3) {
    questions.push(`Why is page load time at ${data.avg_page_load_ms}ms exceeding target?`);
  }

  if (questions.length === 0) {
    questions.push(`How can we further optimize performance to meet latency targets?`);
  }

  return questions.slice(0, 3);
}

/**
 * Generate LLM-based data-driven suggested questions for Performance Chart card
 */
export async function generatePerformanceChartCardQuestions(
  data: PerformanceTrendExtendedData
): Promise<string[]> {
  if (!data.trendPoints || data.trendPoints.length === 0) {
    return ["What strategies can improve application performance?"];
  }

  const values = data.trendPoints.map(p => p.value).filter(v => v > 0);
  const minLatency = Math.min(...values);
  const maxLatency = Math.max(...values);

  const trendDataStr = data.trendPoints.slice(-10).map(p =>
    `${p.label}: ${p.value}ms`
  ).join('\n');

  let trendSummary = '';
  const firstValue = values[0] || 0;
  const lastValue = values[values.length - 1] || 0;

  if (firstValue > 0 && lastValue > 0) {
    const change = lastValue - firstValue;
    const changePercent = Math.round((change / firstValue) * 100);

    if (change > 50) {
      trendSummary = `Trend: WORSENING - Latency increased from ${firstValue}ms to ${lastValue}ms (+${changePercent}%)`;
    } else if (change < -50) {
      trendSummary = `Trend: IMPROVING - Latency decreased from ${firstValue}ms to ${lastValue}ms (${changePercent}%)`;
    } else {
      trendSummary = `Trend: STABLE - Latency around ${data.avgLatency}ms`;
    }

    // Check volatility
    const variance = values.reduce((sum, v) => sum + Math.pow(v - data.avgLatency, 2), 0) / values.length;
    const stdDev = Math.sqrt(variance);
    const cv = data.avgLatency > 0 ? (stdDev / data.avgLatency) * 100 : 0;
    if (cv > 30) {
      trendSummary += `\nVolatility: HIGH - Latency ranges from ${minLatency}ms to ${maxLatency}ms`;
    }

    // Detect spikes
    for (let i = 1; i < data.trendPoints.length; i++) {
      const prev = data.trendPoints[i - 1];
      const curr = data.trendPoints[i];
      if (prev && curr && prev.value > 0 && curr.value > prev.value * 1.5) {
        trendSummary += `\nSpike on ${curr.label}: ${curr.value}ms (was ${prev.value}ms)`;
        break;
      }
    }
  }

  const prompt = PERFORMANCE_CHART_CARD_QUESTIONS_PROMPT
    .replace("{{application_name}}", data.applicationName || "Unknown")
    .replace("{{aggregation_type}}", data.aggregationType || "daily")
    .replace("{{trend_data}}", trendDataStr)
    .replace("{{trend_summary}}", trendSummary)
    .replace("{{min}}", String(minLatency))
    .replace("{{max}}", String(maxLatency));

  try {
    const result = await generateQuestionWithRetry({
      prompt,
      maxTokens: 250,
      temperature: 0.7,
      timeoutMs: 15000,
      fallbackQuestion: null,
      contextLabel: 'PerformanceChartCardQuestions',
    });

    if (result) {
      const jsonMatch = result.match(/\[[\s\S]*\]/);
      if (jsonMatch) {
        const questions = JSON.parse(jsonMatch[0]) as string[];
        if (Array.isArray(questions) && questions.length > 0) {
          console.log(`[PerformanceChartCardQuestions] LLM generated ${questions.length} questions`);
          return questions.slice(0, 3);
        }
      }
    }
  } catch (error: any) {
    console.error(`[PerformanceChartCardQuestions] LLM failed: ${error.message}`);
  }

  return generatePerformanceChartCardQuestionsFallback(data, values);
}

function generatePerformanceChartCardQuestionsFallback(
  data: PerformanceTrendExtendedData,
  values: number[]
): string[] {
  const questions: string[] = [];

  if (values.length >= 2) {
    const firstValue = values[0] || 0;
    const lastValue = values[values.length - 1] || 0;
    const change = lastValue - firstValue;
    if (change > 100) {
      questions.push(`Why has latency increased from ${firstValue}ms to ${lastValue}ms?`);
    } else if (change < -100) {
      questions.push(`How did we achieve the latency improvement from ${firstValue}ms to ${lastValue}ms?`);
    }
  }

  if (data.is_volatile && questions.length < 3) {
    questions.push(`Why is latency volatile and how can we stabilize it?`);
  }

  if (questions.length === 0) {
    questions.push(`What's causing the performance trend for ${data.applicationName}?`);
  }

  return questions.slice(0, 3);
}

/**
 * Generate all LLM-based suggested questions for all performance cards
 */
export async function generateAllPerformanceCardQuestions(
  metricsData: PerformanceMetricsExtendedData,
  trendData?: PerformanceTrendExtendedData
): Promise<PerformanceCardSuggestedQuestions> {
  const [metricsQuestions, chartQuestions] = await Promise.all([
    generatePerformanceMetricsCardQuestions(metricsData),
    trendData
      ? generatePerformanceChartCardQuestions(trendData)
      : Promise.resolve(["How can we optimize application performance?"]),
  ]);

  return {
    performance_metrics: metricsQuestions,
    performance_chart: chartQuestions,
  };
}
