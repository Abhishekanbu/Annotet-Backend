/**
 * Umbrella DNS Security Question Generator - Generates contextual AI questions for umbrella card bulb icon clicks
 *
 * Uses few-shot prompting to generate meaningful, data-driven questions
 * that reference actual metrics from the 7 umbrella card blocks.
 *
 * Updated: 2026-03-13 - Aligned interfaces to match card data contracts
 */

import { generateQuestionWithRetry } from "./questionGenerationHelper";

// =============================================================================
// TYPES
// =============================================================================

export interface UmbrellaKpiData {
  coverage_percent: number;
  version_compliance_percent: number;
  latest_client_version: string;
}

export interface UmbrellaFootprintData {
  total_endpoints: number;
  installed_active: number;
  not_installed: number;
  windows_count: number;
  macos_count: number;
  linux_count: number;
}

export interface UmbrellaComplianceData {
  compliant: number;
  ver_outdated: number;
  not_installed: number;
  inactive: number;
  decommissioned: number;
  no_cmdb_match: number;
}

export interface UmbrellaTrendData {
  months: Array<{
    month: string;
    coverage_percent: number;
    compliance_percent: number;
    endpoint_count: number;
  }>;
}

export interface UmbrellaNoncompliantData {
  total_non_compliant: number;
  top_departments: Array<{ dept: string; count: number }>;
  top_os: Array<{ os: string; count: number }>;
}

export interface UmbrellaSecurityData {
  swg_coverage_percent: number;
  swg_endpoints: number;
  protected_networks: number;
  active_block_lists: number;
  blocked_domains_7d: number;
  security_categories: number;
}

export interface UmbrellaThreatData {
  total_blocked: number;
  malicious_count: number;
  uncategorized_count: number;
  high_dga_count: number;
  top_categories: Array<{ category: string; count: number }>;
}

export interface UmbrellaCardSuggestedQuestions {
  umbrella_kpi_strip?: string[];
  umbrella_endpoint_footprint?: string[];
  umbrella_compliance_summary?: string[];
  umbrella_trend_chart?: string[];
  umbrella_noncompliant_table?: string[];
  umbrella_security_posture?: string[];
  umbrella_threat_intelligence?: string[];
}

// =============================================================================
// FEW-SHOT PROMPTS
// =============================================================================

const UMBRELLA_KPI_CARD_QUESTIONS_PROMPT = `You are an expert at generating specific, data-driven questions about Cisco Umbrella DNS security KPIs.

CRITICAL RULES:
1. Generate EXACTLY 3 questions that reference the ACTUAL NUMBERS from the data below
2. Each question should be SHORT (max 20 words)
3. Questions MUST include specific data values (e.g., "87% coverage", "92% version compliance")
4. Focus on WHY metrics are at this level and HOW to improve them
5. Use EXACT terminology: "coverage", "version compliance", "client version", "Umbrella"

## KPI Data:
- Coverage: {{coverage_percent}}%
- Version Compliance: {{version_compliance_percent}}%
- Latest Client Version: {{latest_client_version}}

## Question Types (generate based on data patterns):
- If coverage < 95%: "Why is Umbrella coverage at {{coverage}}% below the 95% target?"
- If version compliance < 90%: "Why are only {{compliance}}% of endpoints on the latest client version?"
- If coverage >= 95%: "How can we maintain {{coverage}}% Umbrella coverage long-term?"
- General: "What risks exist for endpoints not covered by Umbrella DNS security?"

Return ONLY a JSON array of 3 question strings, nothing else:
["Question 1?", "Question 2?", "Question 3?"]`;

const UMBRELLA_FOOTPRINT_CARD_QUESTIONS_PROMPT = `You are an expert at generating specific, data-driven questions about endpoint deployment footprint.

CRITICAL RULES:
1. Generate EXACTLY 3 questions that reference the ACTUAL NUMBERS from the data below
2. Each question should be SHORT (max 20 words)
3. Questions MUST include specific data values (e.g., "1200 endpoints", "85 not installed")
4. Focus on coverage gaps and OS distribution
5. Use EXACT terminology: "endpoints", "installed", "Windows", "macOS", "Linux"

## Footprint Data:
- Total Endpoints: {{total_endpoints}}
- Installed & Active: {{installed_active}}
- Not Installed: {{not_installed}}
- Windows: {{windows_count}}, macOS: {{macos_count}}, Linux: {{linux_count}}

## Question Types (generate based on data patterns):
- If not_installed > 0: "Why do {{not_installed}} endpoints not have the Umbrella client installed?"
- If inactive > 0: "Why are {{inactive}} of {{total}} endpoints inactive?"
- General: "What is the OS distribution of unprotected endpoints?"

Return ONLY a JSON array of 3 question strings, nothing else:
["Question 1?", "Question 2?", "Question 3?"]`;

const UMBRELLA_COMPLIANCE_CARD_QUESTIONS_PROMPT = `You are an expert at generating specific, data-driven questions about endpoint compliance status.

CRITICAL RULES:
1. Generate EXACTLY 3 questions that reference the ACTUAL NUMBERS from the data below
2. Each question should be SHORT (max 20 words)
3. Questions MUST include specific data values (e.g., "45 outdated", "12 inactive")
4. Focus on non-compliant categories and remediation
5. Use EXACT terminology: "compliant", "outdated", "inactive", "decommissioned", "CMDB"

## Compliance Data:
- Compliant: {{compliant}}
- Version Outdated: {{ver_outdated}}
- Not Installed: {{not_installed}}
- Inactive: {{inactive}}
- Decommissioned: {{decommissioned}}
- No CMDB Match: {{no_cmdb_match}}
- Total: {{total}}

## Question Types (generate based on data patterns):
- If ver_outdated > 0: "Why are {{ver_outdated}} endpoints running outdated Umbrella client versions?"
- If not_installed > 0: "What is the remediation plan for {{not_installed}} endpoints without Umbrella?"
- If no_cmdb_match > 0: "Why do {{no_cmdb_match}} endpoints have no CMDB match?"

Return ONLY a JSON array of 3 question strings, nothing else:
["Question 1?", "Question 2?", "Question 3?"]`;

const UMBRELLA_TREND_CARD_QUESTIONS_PROMPT = `You are an expert at generating specific, data-driven questions about coverage and compliance trends over time.

CRITICAL RULES:
1. Generate EXACTLY 3 questions that reference SPECIFIC months and values from the data
2. Each question should be SHORT (max 25 words)
3. Questions MUST reference actual months and percentages (e.g., "January", "coverage dropped to 88%")
4. Focus on WHY trends/spikes/drops occurred and HOW to improve
5. Use terminology: "coverage", "compliance", "trend", "month", "endpoint count"

## Monthly Data:
{{monthly_data}}

## Trend Summary:
{{trend_summary}}

## Question Types (generate based on data patterns):
- If coverage declining: "Why did coverage drop from {{old}}% to {{new}}%?"
- If compliance improving: "What drove the compliance improvement to {{new}}%?"
- If stable: "How can we push coverage beyond {{current}}%?"
- General: "How has coverage changed over the last 6 months?"

Return ONLY a JSON array of 3 question strings, nothing else:
["Question 1?", "Question 2?", "Question 3?"]`;

const UMBRELLA_NONCOMPLIANT_CARD_QUESTIONS_PROMPT = `You are an expert at generating specific, data-driven questions about non-compliant endpoints.

CRITICAL RULES:
1. Generate EXACTLY 3 questions that reference the ACTUAL NUMBERS from the data below
2. Each question should be SHORT (max 20 words)
3. Questions MUST include specific data values (e.g., "152 non-compliant", "Engineering department")
4. Focus on remediation priorities and department accountability
5. Use terminology: "non-compliant", "department", "OS", "remediation"

## Non-Compliant Data:
- Total Non-Compliant: {{total_non_compliant}}
{{dept_context}}
{{os_context}}

## Question Types (generate based on data patterns):
- If total > 50: "Which departments have the most non-compliant workstations out of {{total}}?"
- If top department known: "Why does {{dept}} have the highest non-compliance rate?"
- General: "What automated remediation can reduce non-compliant endpoint counts?"

Return ONLY a JSON array of 3 question strings, nothing else:
["Question 1?", "Question 2?", "Question 3?"]`;

const UMBRELLA_SECURITY_CARD_QUESTIONS_PROMPT = `You are an expert at generating specific, data-driven questions about DNS security posture and SWG coverage.

CRITICAL RULES:
1. Generate EXACTLY 3 questions that reference the ACTUAL NUMBERS from the data below
2. Each question should be SHORT (max 20 words)
3. Questions MUST include specific data values (e.g., "78% SWG coverage", "1200 blocked domains")
4. Focus on security gaps and threat prevention effectiveness
5. Use terminology: "SWG", "coverage", "block lists", "blocked domains", "security categories"

## Security Posture Data:
- SWG Coverage: {{swg_coverage_percent}}%
- SWG Endpoints: {{swg_endpoints}}
- Protected Networks: {{protected_networks}}
- Active Block Lists: {{active_block_lists}}
- Blocked Domains (7d): {{blocked_domains_7d}}
- Security Categories: {{security_categories}}

## Question Types (generate based on data patterns):
- If SWG < 90%: "Why is SWG coverage at {{swg}}% and which endpoints lack it?"
- If blocked > 0: "What are the {{blocked}} domains blocked in the last 7 days?"
- General: "How effective are our {{categories}} security categories at threat prevention?"

Return ONLY a JSON array of 3 question strings, nothing else:
["Question 1?", "Question 2?", "Question 3?"]`;

const UMBRELLA_THREAT_CARD_QUESTIONS_PROMPT = `You are an expert at generating specific, data-driven questions about DNS threat intelligence.

CRITICAL RULES:
1. Generate EXACTLY 3 questions that reference the ACTUAL NUMBERS from the data below
2. Each question should be SHORT (max 20 words)
3. Questions MUST include specific data values (e.g., "42 malicious domains", "18 high DGA")
4. Focus on threat severity, remediation, and detection improvements
5. Use terminology: "blocked", "malicious", "DGA", "uncategorized", "threat category"

## Threat Intelligence Data:
- Total Blocked: {{total_blocked}}
- Malicious Domains: {{malicious_count}}
- Uncategorized: {{uncategorized_count}}
- High DGA Score: {{high_dga_count}}
{{category_context}}

## Question Types (generate based on data patterns):
- If malicious > 0: "What are the {{malicious}} malicious domains and what is the remediation plan?"
- If high DGA > 0: "What endpoints are generating the {{dga}} high-DGA score requests?"
- If uncategorized > 0: "Should we block the {{uncategorized}} uncategorized domain requests?"
- General: "What proactive threat intelligence can improve DNS security posture?"

Return ONLY a JSON array of 3 question strings, nothing else:
["Question 1?", "Question 2?", "Question 3?"]`;

// =============================================================================
// FALLBACK GENERATORS
// =============================================================================

function generateUmbrellaKpiFallback(data: UmbrellaKpiData): string[] {
  const questions: string[] = [];

  if (data.coverage_percent < 95) {
    questions.push(`Why is coverage at ${data.coverage_percent}% - which endpoints are missing?`);
  } else {
    questions.push(`How can we maintain ${data.coverage_percent}% Umbrella coverage long-term?`);
  }

  if (data.version_compliance_percent < 90) {
    questions.push(`Why are only ${data.version_compliance_percent}% of endpoints on the latest client version?`);
  } else {
    questions.push(`What is the upgrade strategy for the ${data.latest_client_version} client rollout?`);
  }

  questions.push(`What risks exist for endpoints not covered by Umbrella DNS security?`);
  return questions.slice(0, 3);
}

function generateUmbrellaFootprintFallback(data: UmbrellaFootprintData): string[] {
  const questions: string[] = [];

  if (data.not_installed > 0) {
    questions.push(`What is the OS distribution of unprotected endpoints?`);
  } else {
    questions.push(`How can we ensure new endpoints get Umbrella installed at provisioning?`);
  }

  const maxOs = Math.max(data.windows_count, data.macos_count, data.linux_count);
  if (maxOs === data.windows_count) {
    questions.push(`What is the deployment plan for the ${data.windows_count} Windows endpoints?`);
  } else if (maxOs === data.macos_count) {
    questions.push(`What is the deployment plan for the ${data.macos_count} macOS endpoints?`);
  } else {
    questions.push(`What is the deployment plan for the ${data.linux_count} Linux endpoints?`);
  }

  const inactive = data.total_endpoints - data.installed_active;
  if (inactive > 0) {
    questions.push(`Why are ${inactive} of ${data.total_endpoints} endpoints inactive or unprotected?`);
  } else {
    questions.push(`How can we scale Umbrella deployment as the endpoint fleet grows?`);
  }

  return questions.slice(0, 3);
}

function generateUmbrellaComplianceFallback(data: UmbrellaComplianceData): string[] {
  const questions: string[] = [];

  if (data.ver_outdated > 0) {
    questions.push(`How many endpoints are running outdated client versions?`);
  }
  if (data.not_installed > 0 && questions.length < 3) {
    questions.push(`What is the remediation plan for ${data.not_installed} endpoints without Umbrella?`);
  }
  if (data.inactive > 0 && questions.length < 3) {
    questions.push(`Why are ${data.inactive} endpoints reporting as inactive?`);
  }
  if (data.no_cmdb_match > 0 && questions.length < 3) {
    questions.push(`Why do ${data.no_cmdb_match} endpoints have no CMDB match?`);
  }

  if (questions.length === 0) {
    questions.push(`How can we maintain full Umbrella compliance across all endpoints?`);
  }

  return questions.slice(0, 3);
}

function generateUmbrellaTrendFallback(data: UmbrellaTrendData): string[] {
  const questions: string[] = [];

  if (data.months.length === 0) {
    questions.push(`How has coverage changed over the last 6 months?`);
    questions.push(`What seasonal factors affect Umbrella coverage and compliance trends?`);
    questions.push(`How can we establish trend tracking for Umbrella metrics?`);
    return questions.slice(0, 3);
  }

  const firstMonth = data.months[0]!;
  const lastMonth = data.months[data.months.length - 1]!;
  const coverageChange = lastMonth.coverage_percent - firstMonth.coverage_percent;

  if (coverageChange < -1) {
    questions.push(`Why did coverage drop from ${firstMonth.coverage_percent}% to ${lastMonth.coverage_percent}%?`);
  } else if (coverageChange > 1) {
    questions.push(`What drove the coverage improvement from ${firstMonth.coverage_percent}% to ${lastMonth.coverage_percent}%?`);
  } else {
    questions.push(`How has coverage changed over the last 6 months?`);
  }

  const complianceChange = lastMonth.compliance_percent - firstMonth.compliance_percent;
  if (complianceChange < -1) {
    questions.push(`What is causing compliance to decline from ${firstMonth.compliance_percent}% to ${lastMonth.compliance_percent}%?`);
  } else {
    questions.push(`How has compliance trended and what drove improvements?`);
  }

  questions.push(`What seasonal factors affect Umbrella coverage and compliance trends?`);
  return questions.slice(0, 3);
}

function generateUmbrellaNoncompliantFallback(data: UmbrellaNoncompliantData): string[] {
  const questions: string[] = [];

  if (data.total_non_compliant > 50) {
    questions.push(`Which departments have the most non-compliant workstations?`);
  } else if (data.total_non_compliant > 0) {
    questions.push(`What is the remediation plan for the ${data.total_non_compliant} non-compliant endpoints?`);
  } else {
    questions.push(`How can we maintain zero non-compliant endpoints going forward?`);
  }

  if (data.top_departments && data.top_departments.length > 0) {
    questions.push(`Why does ${data.top_departments[0]!.dept} have the highest non-compliance rate?`);
  } else {
    questions.push(`Which business units are most affected by non-compliance?`);
  }

  questions.push(`What automated remediation can reduce non-compliant endpoint counts?`);
  return questions.slice(0, 3);
}

function generateUmbrellaSecurityFallback(data: UmbrellaSecurityData): string[] {
  const questions: string[] = [];

  if (data.swg_coverage_percent < 90) {
    questions.push(`What is our SWG coverage percentage?`);
  } else {
    questions.push(`How can we maintain ${data.swg_coverage_percent}% SWG coverage as fleet grows?`);
  }

  if (data.blocked_domains_7d > 0) {
    questions.push(`What are the ${data.blocked_domains_7d} domains blocked in the last 7 days?`);
  } else {
    questions.push(`Are our ${data.active_block_lists} active block lists covering emerging threats?`);
  }

  questions.push(`How effective are our ${data.security_categories} security categories at threat prevention?`);
  return questions.slice(0, 3);
}

function generateUmbrellaThreatFallback(data: UmbrellaThreatData): string[] {
  const questions: string[] = [];

  if (data.malicious_count > 0) {
    questions.push(`Are there any malicious domains in our block lists?`);
  } else {
    questions.push(`How effective is Umbrella at blocking malicious domain requests?`);
  }

  if (data.high_dga_count > 0) {
    questions.push(`What endpoints are generating the ${data.high_dga_count} high-DGA score requests?`);
  } else if (data.uncategorized_count > 0) {
    questions.push(`Should we block the ${data.uncategorized_count} uncategorized domain requests?`);
  } else {
    questions.push(`What proactive threat intelligence can improve DNS security posture?`);
  }

  if (data.top_categories && data.top_categories.length > 0) {
    questions.push(`Why is "${data.top_categories[0]!.category}" the top threat category and how do we mitigate it?`);
  } else {
    questions.push(`What threat categories are most prevalent across our endpoints?`);
  }

  return questions.slice(0, 3);
}

// =============================================================================
// QUESTION GENERATORS
// =============================================================================

/**
 * Generate LLM-based data-driven suggested questions for Umbrella KPI Strip card
 */
export async function generateUmbrellaKpiCardQuestions(
  data: UmbrellaKpiData
): Promise<string[]> {
  const prompt = UMBRELLA_KPI_CARD_QUESTIONS_PROMPT
    .replace("{{coverage_percent}}", String(data.coverage_percent || 0))
    .replace("{{coverage}}", String(data.coverage_percent || 0))
    .replace("{{version_compliance_percent}}", String(data.version_compliance_percent || 0))
    .replace("{{compliance}}", String(data.version_compliance_percent || 0))
    .replace("{{latest_client_version}}", data.latest_client_version || "Unknown");

  try {
    const result = await generateQuestionWithRetry({
      prompt,
      maxTokens: 200,
      temperature: 0.7,
      timeoutMs: 15000,
      fallbackQuestion: null,
      contextLabel: 'UmbrellaKpiCardQuestions',
    });

    if (result) {
      const jsonMatch = result.match(/\[[\s\S]*\]/);
      if (jsonMatch) {
        const questions = JSON.parse(jsonMatch[0]) as string[];
        if (Array.isArray(questions) && questions.length > 0) {
          console.log(`[UmbrellaKpiCardQuestions] LLM generated ${questions.length} questions`);
          return questions.slice(0, 3);
        }
      }
    }
  } catch (error: any) {
    console.error(`[UmbrellaKpiCardQuestions] LLM failed: ${error.message}`);
  }

  return generateUmbrellaKpiFallback(data);
}

/**
 * Generate LLM-based data-driven suggested questions for Umbrella Endpoint Footprint card
 */
export async function generateUmbrellaFootprintCardQuestions(
  data: UmbrellaFootprintData
): Promise<string[]> {
  const prompt = UMBRELLA_FOOTPRINT_CARD_QUESTIONS_PROMPT
    .replace("{{total_endpoints}}", String(data.total_endpoints || 0))
    .replace("{{total}}", String(data.total_endpoints || 0))
    .replace("{{installed_active}}", String(data.installed_active || 0))
    .replace("{{not_installed}}", String(data.not_installed || 0))
    .replace("{{inactive}}", String(data.total_endpoints - data.installed_active))
    .replace("{{windows_count}}", String(data.windows_count || 0))
    .replace("{{macos_count}}", String(data.macos_count || 0))
    .replace("{{linux_count}}", String(data.linux_count || 0));

  try {
    const result = await generateQuestionWithRetry({
      prompt,
      maxTokens: 200,
      temperature: 0.7,
      timeoutMs: 15000,
      fallbackQuestion: null,
      contextLabel: 'UmbrellaFootprintCardQuestions',
    });

    if (result) {
      const jsonMatch = result.match(/\[[\s\S]*\]/);
      if (jsonMatch) {
        const questions = JSON.parse(jsonMatch[0]) as string[];
        if (Array.isArray(questions) && questions.length > 0) {
          console.log(`[UmbrellaFootprintCardQuestions] LLM generated ${questions.length} questions`);
          return questions.slice(0, 3);
        }
      }
    }
  } catch (error: any) {
    console.error(`[UmbrellaFootprintCardQuestions] LLM failed: ${error.message}`);
  }

  return generateUmbrellaFootprintFallback(data);
}

/**
 * Generate LLM-based data-driven suggested questions for Umbrella Compliance Summary card
 */
export async function generateUmbrellaComplianceCardQuestions(
  data: UmbrellaComplianceData
): Promise<string[]> {
  const total = data.compliant + data.ver_outdated + data.not_installed + data.inactive + data.decommissioned + data.no_cmdb_match;

  const prompt = UMBRELLA_COMPLIANCE_CARD_QUESTIONS_PROMPT
    .replace("{{compliant}}", String(data.compliant || 0))
    .replace("{{ver_outdated}}", String(data.ver_outdated || 0))
    .replace("{{not_installed}}", String(data.not_installed || 0))
    .replace("{{inactive}}", String(data.inactive || 0))
    .replace("{{decommissioned}}", String(data.decommissioned || 0))
    .replace("{{no_cmdb_match}}", String(data.no_cmdb_match || 0))
    .replace("{{total}}", String(total));

  try {
    const result = await generateQuestionWithRetry({
      prompt,
      maxTokens: 200,
      temperature: 0.7,
      timeoutMs: 15000,
      fallbackQuestion: null,
      contextLabel: 'UmbrellaComplianceCardQuestions',
    });

    if (result) {
      const jsonMatch = result.match(/\[[\s\S]*\]/);
      if (jsonMatch) {
        const questions = JSON.parse(jsonMatch[0]) as string[];
        if (Array.isArray(questions) && questions.length > 0) {
          console.log(`[UmbrellaComplianceCardQuestions] LLM generated ${questions.length} questions`);
          return questions.slice(0, 3);
        }
      }
    }
  } catch (error: any) {
    console.error(`[UmbrellaComplianceCardQuestions] LLM failed: ${error.message}`);
  }

  return generateUmbrellaComplianceFallback(data);
}

/**
 * Generate LLM-based data-driven suggested questions for Umbrella Trend Chart card
 */
export async function generateUmbrellaTrendCardQuestions(
  data: UmbrellaTrendData
): Promise<string[]> {
  if (!data.months || data.months.length === 0) {
    return ["How has coverage changed over the last 6 months?"];
  }

  const monthlyDataStr = data.months.map(m =>
    `${m.month}: Coverage=${m.coverage_percent}%, Compliance=${m.compliance_percent}%, Endpoints=${m.endpoint_count}`
  ).join('\n');

  const firstMonth = data.months[0]!;
  const lastMonth = data.months[data.months.length - 1]!;
  let trendSummary = '';

  const coverageChange = lastMonth.coverage_percent - firstMonth.coverage_percent;
  const complianceChange = lastMonth.compliance_percent - firstMonth.compliance_percent;

  if (coverageChange > 1) {
    trendSummary = `Coverage Trend: IMPROVING - from ${firstMonth.coverage_percent}% to ${lastMonth.coverage_percent}%`;
  } else if (coverageChange < -1) {
    trendSummary = `Coverage Trend: DECLINING - from ${firstMonth.coverage_percent}% to ${lastMonth.coverage_percent}%`;
  } else {
    trendSummary = `Coverage Trend: STABLE - around ${lastMonth.coverage_percent}%`;
  }

  if (complianceChange > 1) {
    trendSummary += `\nCompliance Trend: IMPROVING - from ${firstMonth.compliance_percent}% to ${lastMonth.compliance_percent}%`;
  } else if (complianceChange < -1) {
    trendSummary += `\nCompliance Trend: DECLINING - from ${firstMonth.compliance_percent}% to ${lastMonth.compliance_percent}%`;
  } else {
    trendSummary += `\nCompliance Trend: STABLE - around ${lastMonth.compliance_percent}%`;
  }

  // Detect coverage dips
  const avgCoverage = data.months.reduce((sum, m) => sum + m.coverage_percent, 0) / data.months.length;
  for (const month of data.months) {
    if (month.coverage_percent < avgCoverage - 3) {
      trendSummary += `\nCoverage dip in ${month.month}: ${month.coverage_percent}%`;
      break;
    }
  }

  const prompt = UMBRELLA_TREND_CARD_QUESTIONS_PROMPT
    .replace("{{monthly_data}}", monthlyDataStr)
    .replace("{{trend_summary}}", trendSummary)
    .replace("{{old}}", String(firstMonth.coverage_percent))
    .replace("{{new}}", String(lastMonth.coverage_percent))
    .replace("{{current}}", String(lastMonth.coverage_percent));

  try {
    const result = await generateQuestionWithRetry({
      prompt,
      maxTokens: 250,
      temperature: 0.7,
      timeoutMs: 15000,
      fallbackQuestion: null,
      contextLabel: 'UmbrellaTrendCardQuestions',
    });

    if (result) {
      const jsonMatch = result.match(/\[[\s\S]*\]/);
      if (jsonMatch) {
        const questions = JSON.parse(jsonMatch[0]) as string[];
        if (Array.isArray(questions) && questions.length > 0) {
          console.log(`[UmbrellaTrendCardQuestions] LLM generated ${questions.length} questions`);
          return questions.slice(0, 3);
        }
      }
    }
  } catch (error: any) {
    console.error(`[UmbrellaTrendCardQuestions] LLM failed: ${error.message}`);
  }

  return generateUmbrellaTrendFallback(data);
}

/**
 * Generate LLM-based data-driven suggested questions for Umbrella Non-Compliant Table card
 */
export async function generateUmbrellaNoncompliantCardQuestions(
  data: UmbrellaNoncompliantData
): Promise<string[]> {
  const deptContext = data.top_departments && data.top_departments.length > 0
    ? `- Top Departments: ${data.top_departments.map(d => `${d.dept} (${d.count})`).join(', ')}`
    : '- Top Departments: N/A';
  const osContext = data.top_os && data.top_os.length > 0
    ? `- OS Distribution: ${data.top_os.map(o => `${o.os}=${o.count}`).join(', ')}`
    : '- OS Distribution: N/A';

  const prompt = UMBRELLA_NONCOMPLIANT_CARD_QUESTIONS_PROMPT
    .replace("{{total_non_compliant}}", String(data.total_non_compliant || 0))
    .replace("{{total}}", String(data.total_non_compliant || 0))
    .replace("{{dept}}", data.top_departments?.[0]?.dept || "Unknown")
    .replace("{{dept_context}}", deptContext)
    .replace("{{os_context}}", osContext);

  try {
    const result = await generateQuestionWithRetry({
      prompt,
      maxTokens: 200,
      temperature: 0.7,
      timeoutMs: 15000,
      fallbackQuestion: null,
      contextLabel: 'UmbrellaNoncompliantCardQuestions',
    });

    if (result) {
      const jsonMatch = result.match(/\[[\s\S]*\]/);
      if (jsonMatch) {
        const questions = JSON.parse(jsonMatch[0]) as string[];
        if (Array.isArray(questions) && questions.length > 0) {
          console.log(`[UmbrellaNoncompliantCardQuestions] LLM generated ${questions.length} questions`);
          return questions.slice(0, 3);
        }
      }
    }
  } catch (error: any) {
    console.error(`[UmbrellaNoncompliantCardQuestions] LLM failed: ${error.message}`);
  }

  return generateUmbrellaNoncompliantFallback(data);
}

/**
 * Generate LLM-based data-driven suggested questions for Umbrella Security Posture card
 */
export async function generateUmbrellaSecurityCardQuestions(
  data: UmbrellaSecurityData
): Promise<string[]> {
  const prompt = UMBRELLA_SECURITY_CARD_QUESTIONS_PROMPT
    .replace("{{swg_coverage_percent}}", String(data.swg_coverage_percent || 0))
    .replace("{{swg}}", String(data.swg_coverage_percent || 0))
    .replace("{{swg_endpoints}}", String(data.swg_endpoints || 0))
    .replace("{{protected_networks}}", String(data.protected_networks || 0))
    .replace("{{active_block_lists}}", String(data.active_block_lists || 0))
    .replace("{{blocked_domains_7d}}", String(data.blocked_domains_7d || 0))
    .replace("{{blocked}}", String(data.blocked_domains_7d || 0))
    .replace("{{security_categories}}", String(data.security_categories || 0))
    .replace("{{categories}}", String(data.security_categories || 0));

  try {
    const result = await generateQuestionWithRetry({
      prompt,
      maxTokens: 200,
      temperature: 0.7,
      timeoutMs: 15000,
      fallbackQuestion: null,
      contextLabel: 'UmbrellaSecurityCardQuestions',
    });

    if (result) {
      const jsonMatch = result.match(/\[[\s\S]*\]/);
      if (jsonMatch) {
        const questions = JSON.parse(jsonMatch[0]) as string[];
        if (Array.isArray(questions) && questions.length > 0) {
          console.log(`[UmbrellaSecurityCardQuestions] LLM generated ${questions.length} questions`);
          return questions.slice(0, 3);
        }
      }
    }
  } catch (error: any) {
    console.error(`[UmbrellaSecurityCardQuestions] LLM failed: ${error.message}`);
  }

  return generateUmbrellaSecurityFallback(data);
}

/**
 * Generate LLM-based data-driven suggested questions for Umbrella Threat Intelligence card
 */
export async function generateUmbrellaThreatCardQuestions(
  data: UmbrellaThreatData
): Promise<string[]> {
  const categoryContext = data.top_categories && data.top_categories.length > 0
    ? `- Top Categories: ${data.top_categories.map(c => `${c.category} (${c.count})`).join(', ')}`
    : '- Top Categories: N/A';

  const prompt = UMBRELLA_THREAT_CARD_QUESTIONS_PROMPT
    .replace("{{total_blocked}}", String(data.total_blocked || 0))
    .replace("{{malicious_count}}", String(data.malicious_count || 0))
    .replace("{{malicious}}", String(data.malicious_count || 0))
    .replace("{{uncategorized_count}}", String(data.uncategorized_count || 0))
    .replace("{{uncategorized}}", String(data.uncategorized_count || 0))
    .replace("{{high_dga_count}}", String(data.high_dga_count || 0))
    .replace("{{dga}}", String(data.high_dga_count || 0))
    .replace("{{category_context}}", categoryContext);

  try {
    const result = await generateQuestionWithRetry({
      prompt,
      maxTokens: 200,
      temperature: 0.7,
      timeoutMs: 15000,
      fallbackQuestion: null,
      contextLabel: 'UmbrellaThreatCardQuestions',
    });

    if (result) {
      const jsonMatch = result.match(/\[[\s\S]*\]/);
      if (jsonMatch) {
        const questions = JSON.parse(jsonMatch[0]) as string[];
        if (Array.isArray(questions) && questions.length > 0) {
          console.log(`[UmbrellaThreatCardQuestions] LLM generated ${questions.length} questions`);
          return questions.slice(0, 3);
        }
      }
    }
  } catch (error: any) {
    console.error(`[UmbrellaThreatCardQuestions] LLM failed: ${error.message}`);
  }

  return generateUmbrellaThreatFallback(data);
}

// =============================================================================
// MAIN EXPORT
// =============================================================================

/**
 * Generate all LLM-based suggested questions for all 7 umbrella cards in parallel
 */
export async function generateAllUmbrellaCardQuestions(
  kpiData: UmbrellaKpiData,
  footprintData: UmbrellaFootprintData,
  complianceData: UmbrellaComplianceData,
  trendData: UmbrellaTrendData,
  noncompliantData: UmbrellaNoncompliantData,
  securityData: UmbrellaSecurityData,
  threatData: UmbrellaThreatData,
): Promise<UmbrellaCardSuggestedQuestions> {
  // Generate questions for all 7 umbrella cards in parallel
  const [
    kpiQuestions,
    footprintQuestions,
    complianceQuestions,
    trendQuestions,
    noncompliantQuestions,
    securityQuestions,
    threatQuestions,
  ] = await Promise.all([
    generateUmbrellaKpiCardQuestions(kpiData),
    generateUmbrellaFootprintCardQuestions(footprintData),
    generateUmbrellaComplianceCardQuestions(complianceData),
    generateUmbrellaTrendCardQuestions(trendData),
    generateUmbrellaNoncompliantCardQuestions(noncompliantData),
    generateUmbrellaSecurityCardQuestions(securityData),
    generateUmbrellaThreatCardQuestions(threatData),
  ]);

  return {
    umbrella_kpi_strip: kpiQuestions,
    umbrella_endpoint_footprint: footprintQuestions,
    umbrella_compliance_summary: complianceQuestions,
    umbrella_trend_chart: trendQuestions,
    umbrella_noncompliant_table: noncompliantQuestions,
    umbrella_security_posture: securityQuestions,
    umbrella_threat_intelligence: threatQuestions,
  };
}
