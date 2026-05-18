/**
 * Card Rating Utility Functions
 *
 * This file contains all the logic for determining badge types and labels
 * based on the thresholds defined in cardRatingConfig.ts
 */

import {
  RATING_LABELS,
  RATING_COLORS,
  CODE_COVERAGE,
  CODE_RELIABILITY,
  CODE_MAINTAINABILITY,
  DUPLICATED_LINES,
  UPTIME,
  MTTR,
  MTTA,
  INCIDENT_COUNT,
  OVERALL_QUALITY_RATING,
} from "./cardRatingConfig";

// =============================================================================
// TYPE DEFINITIONS
// =============================================================================
export type BadgeType = "good" | "warning" | "critical";

// =============================================================================
// HELPER FUNCTIONS
// =============================================================================

/**
 * Get color for badge type
 */
export function getRatingColor(badgeType: BadgeType): string {
  return RATING_COLORS[badgeType];
}

/**
 * Get label for badge type (generic)
 */
export function getRatingLabel(badgeType: BadgeType): string {
  switch (badgeType) {
    case "good": return RATING_LABELS.GOOD;
    case "warning": return RATING_LABELS.NEEDS_IMPROVEMENT;
    case "critical": return RATING_LABELS.POOR;
  }
}

// =============================================================================
// CODE COVERAGE
// =============================================================================

export function getCodeCoverageBadgeType(coverage: string): BadgeType {
  if (coverage === "NA") return "warning";
  const coverageNum = parseFloat(coverage);
  if (coverageNum >= CODE_COVERAGE.GOOD_MIN) return "good";
  if (coverageNum < CODE_COVERAGE.POOR_MAX) return "critical";
  return "warning";
}

export function getCodeCoverageLabel(badgeType: BadgeType): string {
  return getRatingLabel(badgeType);
}

// =============================================================================
// CODE RELIABILITY
// =============================================================================

export function getCodeReliabilityBadgeType(rating: string): BadgeType {
  if (CODE_RELIABILITY.GOOD.includes(rating)) return "good";
  if (CODE_RELIABILITY.NEEDS_IMPROVEMENT.includes(rating)) return "warning";
  return "critical";
}

export function getCodeReliabilityLabel(badgeType: BadgeType): string {
  return getRatingLabel(badgeType);
}

// =============================================================================
// CODE MAINTAINABILITY
// =============================================================================

export function getCodeMaintainabilityBadgeType(rating: string): BadgeType {
  if (CODE_MAINTAINABILITY.GOOD.includes(rating)) return "good";
  if (CODE_MAINTAINABILITY.NEEDS_IMPROVEMENT.includes(rating)) return "warning";
  return "critical";
}

export function getCodeMaintainabilityLabel(badgeType: BadgeType): string {
  return getRatingLabel(badgeType);
}

// =============================================================================
// DUPLICATED LINES
// =============================================================================

export function getDuplicatedLinesBadgeType(density: string): BadgeType {
  if (density === "NA") return "good";
  const dupNum = parseFloat(density);
  if (dupNum > DUPLICATED_LINES.POOR_MIN) return "critical";
  if (dupNum > DUPLICATED_LINES.GOOD_MAX) return "warning";
  return "good";
}

export function getDuplicatedLinesLabel(badgeType: BadgeType): string {
  return getRatingLabel(badgeType);
}

// =============================================================================
// UPTIME
// =============================================================================

export function getUptimeBadgeType(uptimePercent: number): BadgeType {
  if (uptimePercent >= UPTIME.GOOD_MIN) return "good";
  if (uptimePercent >= UPTIME.WARNING_MIN) return "warning";
  return "critical";
}

export function getUptimeLabel(badgeType: BadgeType): string {
  return getRatingLabel(badgeType);
}

// =============================================================================
// MTTR
// =============================================================================

export function getMttrBadgeType(mttrMinutes: number): BadgeType {
  if (mttrMinutes <= MTTR.GOOD_MAX) return "good";
  if (mttrMinutes <= MTTR.WARNING_MAX) return "warning";
  return "critical";
}

export function getMttrLabel(badgeType: BadgeType): string {
  return getRatingLabel(badgeType);
}

// =============================================================================
// MTTA
// =============================================================================

export function getMttaBadgeType(mttaMinutes: number): BadgeType {
  if (mttaMinutes <= MTTA.GOOD_MAX) return "good";
  if (mttaMinutes <= MTTA.WARNING_MAX) return "warning";
  return "critical";
}

export function getMttaLabel(badgeType: BadgeType): string {
  return getRatingLabel(badgeType);
}

// =============================================================================
// INCIDENT COUNT
// =============================================================================

export function getIncidentCountBadgeType(incidentCount: number): BadgeType {
  if (incidentCount <= INCIDENT_COUNT.GOOD_MAX) return "good";
  if (incidentCount <= INCIDENT_COUNT.WARNING_MAX) return "warning";
  return "critical";
}

export function getIncidentCountLabel(badgeType: BadgeType): string {
  return getRatingLabel(badgeType);
}

// =============================================================================
// OVERALL QUALITY RATING
// =============================================================================

export function getOverallQualityRatingBadgeType(rating: string): BadgeType {
  if (!rating || rating === "NA") return "warning";
  const upperRating = rating.toUpperCase();
  if (OVERALL_QUALITY_RATING.GOOD.includes(upperRating)) return "good";
  if (OVERALL_QUALITY_RATING.NEEDS_IMPROVEMENT.includes(upperRating)) return "warning";
  return "critical";
}

export function getOverallQualityRatingLabel(badgeType: BadgeType): string {
  return getRatingLabel(badgeType);
}
