/**
 * sentineloneQuestionGeneration.ts
 *
 * Generates AI-powered suggested questions for SentinelOne dashboard card blocks.
 * Each block gets 3 contextual questions based on current data.
 */

import type { SentinelOneMetricsResult } from "../databases/SentinelOneMetricsClient";

// Keep legacy interface for backward compatibility with insights API
export interface SentinelOneKpiData {
    coverage_percent: number;
    version_compliance_percent: number;
    latest_versions: { os_type: string; latest_version: string | null }[];
}

export interface SentinelOneCardSuggestedQuestions {
    sentinelone_kpi_strip?: string[];
    sentinelone_endpoint_footprint?: string[];
    sentinelone_compliance_summary?: string[];
    sentinelone_trend_chart?: string[];
    sentinelone_noncompliant_table?: string[];
}

/**
 * Generate suggested questions for all SentinelOne card blocks.
 * Accepts full SentinelOneMetricsResult for data-driven interpolation,
 * or falls back to SentinelOneKpiData for backward compatibility.
 */
export function generateSentinelOneCardQuestions(
    input: SentinelOneMetricsResult | SentinelOneKpiData | null,
): SentinelOneCardSuggestedQuestions {
    // Extract values — handle both full result and legacy KpiData
    const isFull = input && "compliance_summary" in input;
    const coverage = isFull
        ? (input as SentinelOneMetricsResult).compliance_summary.coverage_pct
        : (input as SentinelOneKpiData)?.coverage_percent ?? 0;
    const compliance = isFull
        ? (input as SentinelOneMetricsResult).compliance_summary.version_compliance_pct
        : (input as SentinelOneKpiData)?.version_compliance_percent ?? 0;

    // Full-result-only values
    const full = isFull ? (input as SentinelOneMetricsResult) : null;
    const notInstalled = full?.compliance_summary.count_not_installed ?? 0;
    const outdated = full?.compliance_summary.count_version_outdated ?? 0;
    const infected = full?.threat_summary.infected_agents ?? 0;
    const totalCmdb = full?.compliance_summary.total_cmdb_workstations ?? 0;
    const activeAgents = full?.compliance_summary.total_s1_agents_active ?? 0;

    return {
        sentinelone_kpi_strip: [
            `SentinelOne coverage is ${coverage.toFixed(1)}% — what are the ${notInstalled} unprotected workstations?`,
            infected > 0
                ? `${infected} endpoints are infected — what are the active threats?`
                : `Are there any infected endpoints in SentinelOne?`,
            `How does our ${compliance.toFixed(1)}% version compliance compare to the 90% target?`,
        ],
        sentinelone_endpoint_footprint: [
            `Of ${totalCmdb.toLocaleString()} CMDB workstations, ${activeAgents.toLocaleString()} have S1 — what about the rest?`,
            `What is the OS distribution across our endpoint fleet?`,
            notInstalled > 0
                ? `Which ${notInstalled} workstations are missing SentinelOne protection?`
                : `How many endpoints are missing SentinelOne protection?`,
        ],
        sentinelone_compliance_summary: [
            coverage < 95
                ? `Why is SentinelOne coverage at ${coverage.toFixed(1)}% instead of 95%? What are the ${notInstalled} gaps?`
                : `Coverage is ${coverage.toFixed(1)}% — what keeps us above the 95% target?`,
            outdated > 0
                ? `${outdated} endpoints have outdated S1 agents — which ones are furthest behind?`
                : `How many endpoints are running the latest SentinelOne agent?`,
            `What percentage of endpoints are version compliant vs outdated?`,
        ],
        sentinelone_trend_chart: [
            `How has SentinelOne coverage trended over the last 6 months?`,
            `Is our agent version compliance improving or declining?`,
            `Show me the compliance trend by OS type`,
        ],
        sentinelone_noncompliant_table: [
            notInstalled > 0
                ? `Which ${notInstalled} workstations still need SentinelOne installed?`
                : `Which workstations still need SentinelOne installed?`,
            outdated > 0
                ? `List the ${outdated} endpoints with outdated agent versions`
                : `List the endpoints with the most outdated agent versions`,
            `How many endpoints have been inactive for more than 7 days?`,
        ],
    };
}
