/**
 * RemediationProgressService - Remediation Progress Analysis across platform/vulnType/location combinations
 *
 * Generates structured JSON for the Remediation Progress Dashboard that shows:
 * - Summary cards (net change, avg change, improving/declining counts)
 * - Top/Bottom performers by weighted change
 * - Full table with severity mix and status
 *
 * Triggered by questions like:
 * - "Show me remediation progress analysis"
 * - "Vulnerability remediation progress"
 * - "Remediation progress dashboard"
 *
 * Severity weights: Zero Day (4x), Critical (3x), High (2x), Others (1x)
 * Age weights: 90+ days (3x), 60-90 days (2x), 0-60 days (1x)
 *
 * OPTIMIZED: Uses single SQL query to fetch all data instead of multiple calls
 */

import {
  VulnerabilityMetricsClient,
  type RemediationProgressDBRow,
} from "../databases/VulnerabilityMetricsClient";

// =============================================================================
// TYPE DEFINITIONS
// =============================================================================

// Age breakdown for a severity level
export interface AgeBreakdown {
  age0: number;   // 0-60 days
  age60: number;  // 60-90 days
  age90: number;  // 90+ days
}

// Severity breakdown with age buckets
export interface SeverityAgeBreakdown {
  zeroDay: AgeBreakdown;
  critical: AgeBreakdown;
  high: AgeBreakdown;
  others: AgeBreakdown;  // medium + low + none
}

// Status of a combination
export type RemediationStatus = 'improving' | 'steady' | 'stagnant' | 'declining';

// A single platform/vulnType/location combination
export interface RemediationCombination {
  platform: string;
  vulnType: string;
  location: string;
  lastMonth: SeverityAgeBreakdown;
  current: SeverityAgeBreakdown;
  trend: number[];  // Last 6 data points for sparkline
  status: RemediationStatus;
  // Pre-calculated fields for UI convenience
  lastMonthTotal: number;       // Sum of all last month counts
  currentTotal: number;         // Sum of all current counts
  change: number;               // Absolute change (currentTotal - lastMonthTotal)
  changePercent: number;        // Percentage change ((curr - last) / last) * 100
  weightedChangePercent: number; // Weighted percentage change using severity & age weights
}

// Summary statistics
export interface RemediationSummary {
  netChange: number;           // Total vulnerabilities reduced (positive = reduced)
  avgChangePercent: number;    // Average % change across combinations
  improvingCount: number;      // Number of improving combinations
  decliningCount: number;      // Number of declining combinations
  steadyCount: number;         // Number of steady combinations
  stagnantCount: number;       // Number of stagnant combinations
  totalCombinations: number;   // Total combinations analyzed
}

// Period labels for the header
export interface PeriodLabels {
  lastMonth: string;  // e.g., "Dec 2025"
  currentMonth: string;  // e.g., "Jan 2026"
}

// Full result structure
export interface RemediationProgressResult {
  contentType: 'remediation-progress';
  title: string;
  subtitle: string;
  summary: RemediationSummary;
  periodLabels: PeriodLabels;
  combinations: RemediationCombination[];
  topPerformers: RemediationCombination[];  // Top 3 by weighted improvement
  bottomPerformers: RemediationCombination[];  // Bottom 3 by weighted change
  generatedAt: string;
}

// =============================================================================
// CONSTANTS
// =============================================================================

// Severity weights for weighted calculations
const SEVERITY_WEIGHTS = {
  zeroDay: 4,
  critical: 3,
  high: 2,
  others: 1,
};

// Age weights for weighted calculations
const AGE_WEIGHTS = {
  age0: 1,   // 0-60 days
  age60: 2,  // 60-90 days
  age90: 3,  // 90+ days
};

// =============================================================================
// HELPER FUNCTIONS
// =============================================================================

/**
 * Sum all vulnerabilities for a severity level
 */
function sumBySeverity(data: SeverityAgeBreakdown, sev: keyof SeverityAgeBreakdown): number {
  return data[sev].age0 + data[sev].age60 + data[sev].age90;
}

/**
 * Get total count from severity/age breakdown
 */
function getTotal(data: SeverityAgeBreakdown): number {
  return (
    sumBySeverity(data, 'zeroDay') +
    sumBySeverity(data, 'critical') +
    sumBySeverity(data, 'high') +
    sumBySeverity(data, 'others')
  );
}

/**
 * Get weighted total (severity * age weights)
 */
function getWeightedTotal(data: SeverityAgeBreakdown): number {
  let total = 0;
  const severities: (keyof SeverityAgeBreakdown)[] = ['zeroDay', 'critical', 'high', 'others'];
  const ages: (keyof AgeBreakdown)[] = ['age0', 'age60', 'age90'];

  for (const sev of severities) {
    for (const age of ages) {
      total += data[sev][age] * SEVERITY_WEIGHTS[sev] * AGE_WEIGHTS[age];
    }
  }
  return total;
}

/**
 * Calculate weighted change percentage
 */
function getWeightedChange(combo: RemediationCombination): number {
  const lastW = getWeightedTotal(combo.lastMonth);
  const currW = getWeightedTotal(combo.current);
  return lastW === 0 ? 0 : ((currW - lastW) / lastW) * 100;
}

/**
 * Calculate simple change percentage
 */
function getChange(combo: RemediationCombination): number {
  const last = getTotal(combo.lastMonth);
  const curr = getTotal(combo.current);
  return last === 0 ? 0 : ((curr - last) / last) * 100;
}

/**
 * Determine status based on weighted change
 */
function determineStatus(weightedChange: number, combo: RemediationCombination): RemediationStatus {
  // If weighted change is significantly negative, improving
  if (weightedChange < -10) return 'improving';
  // If weighted change is significantly positive, declining
  if (weightedChange > 10) return 'declining';

  // Check if counts are actually changing
  const lastTotal = getTotal(combo.lastMonth);
  const currTotal = getTotal(combo.current);
  const absoluteChange = Math.abs(currTotal - lastTotal);

  // If very little change, stagnant
  if (absoluteChange < 5 && Math.abs(weightedChange) < 5) return 'stagnant';

  // Otherwise steady
  return 'steady';
}

/**
 * Get month label from date
 */
function getMonthLabel(date: Date): string {
  return date.toLocaleDateString('en-US', { month: 'short', year: 'numeric' });
}

/**
 * Create empty SeverityAgeBreakdown
 */
function createEmptyBreakdown(): SeverityAgeBreakdown {
  return {
    zeroDay: { age0: 0, age60: 0, age90: 0 },
    critical: { age0: 0, age60: 0, age90: 0 },
    high: { age0: 0, age60: 0, age90: 0 },
    others: { age0: 0, age60: 0, age90: 0 },
  };
}

// =============================================================================
// SERVICE IMPLEMENTATION
// =============================================================================

export class RemediationProgressService {
  private static instance: RemediationProgressService | null = null;
  private metricsClient: VulnerabilityMetricsClient;

  private constructor() {
    this.metricsClient = new VulnerabilityMetricsClient();
  }

  static getInstance(): RemediationProgressService {
    if (!RemediationProgressService.instance) {
      RemediationProgressService.instance = new RemediationProgressService();
    }
    return RemediationProgressService.instance;
  }

  /**
   * Check if a query is asking for remediation progress analysis
   */
  static isRemediationProgressQuestion(query: string): boolean {
    const queryLower = query.toLowerCase();
    const patterns = [
      'remediation progress',
      'remediation analysis',
      'progress analysis',
      'vulnerability progress',
      'vuln progress',
      'remediation dashboard',
      'progress dashboard',
      'remediation status',
      'fixing progress',
      'fix progress',
    ];
    return patterns.some(p => queryLower.includes(p));
  }

  /**
   * Get remediation progress analysis data - OPTIMIZED with single query
   */
  async getRemediationProgressData(): Promise<RemediationProgressResult | null> {
    console.log(`[RemediationProgressService] Getting remediation progress data (optimized)`);
    const startTime = Date.now();

    try {
      // Use optimized single query to fetch all data
      const dbResult = await this.metricsClient.getRemediationProgressData();

      if (!dbResult || !dbResult.rows || dbResult.rows.length === 0) {
        console.error('[RemediationProgressService] No data returned from optimized query');
        return null;
      }

      console.log(`[RemediationProgressService] Processing ${dbResult.rows.length} rows from DB`);

      // Transform DB rows into combinations
      const combinations = this.transformDBRowsToCombinations(dbResult.rows);

      if (combinations.length === 0) {
        console.error('[RemediationProgressService] No combinations with data found after transformation');
        return null;
      }

      // Sort combinations by weighted change (best to worst)
      const sorted = [...combinations].sort((a, b) => getWeightedChange(a) - getWeightedChange(b));

      // Calculate summary
      const summary = this.calculateSummary(combinations);

      // Get period labels
      const now = new Date();
      const lastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      const periodLabels: PeriodLabels = {
        lastMonth: getMonthLabel(lastMonth),
        currentMonth: getMonthLabel(now),
      };

      // Get top 3 (most improvement) and bottom 3 (least improvement)
      const topPerformers = sorted.slice(0, 3);
      const bottomPerformers = sorted.slice(-3).reverse();

      const elapsed = Date.now() - startTime;
      console.log(`[RemediationProgressService] Completed in ${elapsed}ms with ${combinations.length} combinations`);

      return {
        contentType: 'remediation-progress',
        title: 'Remediation Progress Analysis',
        subtitle: `Comparing vulnerability changes over past 30 days · Weighted by severity & age`,
        summary,
        periodLabels,
        combinations: sorted,
        topPerformers,
        bottomPerformers,
        generatedAt: new Date().toISOString(),
      };
    } catch (error: any) {
      console.error(`[RemediationProgressService] Error getting remediation progress:`, error);
      return null;
    }
  }

  /**
   * Transform DB rows into RemediationCombination objects
   */
  private transformDBRowsToCombinations(rows: RemediationProgressDBRow[]): RemediationCombination[] {
    // Group rows by platform/vulnType/location
    const comboMap = new Map<string, {
      platform: string;
      vulnType: string;
      location: string;
      current: SeverityAgeBreakdown;
      lastMonth: SeverityAgeBreakdown;
    }>();

    for (const row of rows) {
      // Skip 'Other' categories
      if (row.platform === 'Other' || row.vuln_type === 'Other' || row.location === 'Other') {
        continue;
      }

      const key = `${row.platform}|${row.vuln_type}|${row.location}`;

      if (!comboMap.has(key)) {
        comboMap.set(key, {
          platform: row.platform,
          vulnType: row.vuln_type,
          location: row.location,
          current: createEmptyBreakdown(),
          lastMonth: createEmptyBreakdown(),
        });
      }

      const combo = comboMap.get(key)!;

      // Map severity_group to our structure
      const sevKey = row.severity_group as 'critical' | 'high' | 'others';
      const ageKey = row.age_bucket as 'age0' | 'age60' | 'age90';

      // Validate keys
      if (['critical', 'high', 'others'].includes(sevKey) && ['age0', 'age60', 'age90'].includes(ageKey)) {
        combo.current[sevKey][ageKey] = Number(row.current_count) || 0;
        combo.lastMonth[sevKey][ageKey] = Number(row.last_count) || 0;
      }
    }

    // Convert map to array of RemediationCombination objects
    const combinations: RemediationCombination[] = [];

    for (const [, combo] of comboMap) {
      // Skip if no current data
      if (getTotal(combo.current) === 0) {
        continue;
      }

      // Generate simple trend (just current and last month totals repeated)
      const currentTotal = getTotal(combo.current);
      const lastTotal = getTotal(combo.lastMonth);
      const trend = [lastTotal, lastTotal, lastTotal, currentTotal, currentTotal, currentTotal];

      // Calculate change values
      const change = currentTotal - lastTotal;
      const changePercent = lastTotal === 0 ? 0 : ((currentTotal - lastTotal) / lastTotal) * 100;

      // Calculate weighted change
      const lastWeighted = getWeightedTotal(combo.lastMonth);
      const currWeighted = getWeightedTotal(combo.current);
      const weightedChangePercent = lastWeighted === 0 ? 0 : ((currWeighted - lastWeighted) / lastWeighted) * 100;

      const remediationCombo: RemediationCombination = {
        platform: combo.platform,
        vulnType: combo.vulnType,
        location: combo.location,
        lastMonth: combo.lastMonth,
        current: combo.current,
        trend,
        status: 'steady',
        // Pre-calculated fields
        lastMonthTotal: lastTotal,
        currentTotal: currentTotal,
        change: change,
        changePercent: Math.round(changePercent * 10) / 10,  // Round to 1 decimal
        weightedChangePercent: Math.round(weightedChangePercent * 10) / 10,  // Round to 1 decimal
      };

      // Determine status based on weighted change
      remediationCombo.status = determineStatus(weightedChangePercent, remediationCombo);

      combinations.push(remediationCombo);
    }

    return combinations;
  }

  /**
   * Calculate summary statistics
   */
  private calculateSummary(combinations: RemediationCombination[]): RemediationSummary {
    const totalLast = combinations.reduce((sum, c) => sum + getTotal(c.lastMonth), 0);
    const totalCurr = combinations.reduce((sum, c) => sum + getTotal(c.current), 0);
    const netChange = totalLast - totalCurr;

    const changes = combinations.map(c => getChange(c));
    const avgChangePercent = changes.length > 0
      ? changes.reduce((sum, c) => sum + c, 0) / changes.length
      : 0;

    const improvingCount = combinations.filter(c => c.status === 'improving').length;
    const decliningCount = combinations.filter(c => c.status === 'declining').length;
    const steadyCount = combinations.filter(c => c.status === 'steady').length;
    const stagnantCount = combinations.filter(c => c.status === 'stagnant').length;

    return {
      netChange,
      avgChangePercent: Math.round(avgChangePercent * 10) / 10,
      improvingCount,
      decliningCount,
      steadyCount,
      stagnantCount,
      totalCombinations: combinations.length,
    };
  }

  /**
   * Close database connections
   */
  static async closeConnections(): Promise<void> {
    if (RemediationProgressService.instance) {
      await RemediationProgressService.instance.metricsClient.close();
      RemediationProgressService.instance = null;
    }
    console.log("[RemediationProgressService] Connections closed");
  }
}

// Export singleton getter
export const getRemediationProgressService = (): RemediationProgressService => {
  return RemediationProgressService.getInstance();
};
