/**
 * Centralized Configuration for Card Rating Thresholds
 *
 * This file contains ONLY threshold values for all cards.
 * Easy to read and modify when needed.
 *
 * RATING SYSTEM:
 * - GOOD (green)           = Metric meets target
 * - NEEDS IMPROVEMENT (amber) = Metric needs attention
 * - POOR (red)             = Metric is critical
 */

// =============================================================================
// LABELS & COLORS
// =============================================================================
export const RATING_LABELS = {
  GOOD: "GOOD",
  NEEDS_IMPROVEMENT: "NEEDS IMPROVEMENT",
  POOR: "POOR",
};

export const RATING_COLORS = {
  good: "#10b981",      // Green
  warning: "#f59e0b",   // Amber
  critical: "#ef4444",  // Red
};

// =============================================================================
// CODE COVERAGE (Percentage)
// =============================================================================
export const CODE_COVERAGE = {
  GOOD_MIN: 85,         // >= 85% is GOOD
  POOR_MAX: 50,         // < 50% is POOR
  // 50% - 84.9% is NEEDS IMPROVEMENT
};

// =============================================================================
// CODE RELIABILITY (SonarQube A-E Rating)
// =============================================================================
export const CODE_RELIABILITY = {
  GOOD: ["A"],          // A rating = GOOD
  NEEDS_IMPROVEMENT: ["B", "C"],  // B or C = NEEDS IMPROVEMENT
  POOR: ["D", "E"],     // D or E = POOR
};

// =============================================================================
// CODE MAINTAINABILITY (SonarQube A-E Rating)
// =============================================================================
export const CODE_MAINTAINABILITY = {
  GOOD: ["A"],          // A rating = GOOD
  NEEDS_IMPROVEMENT: ["B", "C"],  // B or C = NEEDS IMPROVEMENT
  POOR: ["D", "E"],     // D or E = POOR
};

// =============================================================================
// DUPLICATED LINES (Percentage)
// =============================================================================
export const DUPLICATED_LINES = {
  GOOD_MAX: 3,          // <= 3% is GOOD
  POOR_MIN: 5,          // > 5% is POOR
  // 3% - 5% is NEEDS IMPROVEMENT
};

// =============================================================================
// UPTIME (Percentage)
// =============================================================================
export const UPTIME = {
  GOOD_MIN: 99.9,       // >= 99.9% is GOOD (SLA target)
  WARNING_MIN: 99.5,    // >= 99.5% is NEEDS IMPROVEMENT
  // < 99.5% is POOR
};

// =============================================================================
// MTTR - Mean Time to Recover (Minutes)
// For Critical/High priority alerts
// =============================================================================
export const MTTR = {
  GOOD_MAX: 60,         // <= 1 hour is GOOD
  WARNING_MAX: 240,     // <= 4 hours is NEEDS IMPROVEMENT
  // > 4 hours is POOR
};

// =============================================================================
// MTTA - Mean Time to Acknowledge (Minutes)
// For Critical/High/Medium priority alerts (15 min SLA)
// For Low priority alerts (60 min SLA)
// =============================================================================
export const MTTA = {
  GOOD_MAX: 15,         // Critical/High/Medium <= 15 mins is GOOD
  WARNING_MAX: 60,      // Low priority <= 60 mins is GOOD
  // > thresholds is POOR
};

// =============================================================================
// INCIDENT COUNT (Number of incidents in 30 days)
// =============================================================================
export const INCIDENT_COUNT = {
  GOOD_MAX: 0,          // 0 incidents = GOOD
  WARNING_MAX: 5,       // <= 5 incidents = NEEDS IMPROVEMENT
  // > 5 incidents = POOR
};

// =============================================================================
// OVERALL QUALITY RATING (SonarQube A-E Rating - Composite)
// This is the averaged rating from reliability, security, maintainability
// =============================================================================
export const OVERALL_QUALITY_RATING = {
  GOOD: ["A"],          // A rating = GOOD (green)
  NEEDS_IMPROVEMENT: ["B"],  // B = NEEDS IMPROVEMENT (amber)
  POOR: ["C", "D", "E"],     // C, D, E = POOR (red)
};
