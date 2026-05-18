/**
 * Type definitions for projectMapping.json
 *
 * This file provides TypeScript interfaces for the project mapping configuration
 * used to resolve user-friendly project names to service-specific identifiers.
 */

/**
 * Snyk project identifier - maps org ID to project IDs
 * A project can have multiple orgs, and each org can have multiple comma-separated project IDs
 * null values indicate "not configured"
 */
export interface SnykMapping {
  orgID: string | null;
  projectID: string | null; // Can be comma-separated list of UUIDs, or null if not configured
}

/**
 * Individual project mapping entry
 * Maps a canonical project name to its identifiers across various services
 */
export interface ProjectMappingEntry {
  /** Snyk org/project mappings - array of org+project pairs, or null if not configured */
  snyk: SnykMapping[] | null;

  /** Jira project key(s) - comma-separated if multiple */
  jira: string | null;

  /** Jira JQL filter for additional query constraints */
  jira_jql?: string | null;

  /** SonarQube project key(s) - comma-separated if multiple */
  sonarqube: string | null;

  /** Datadog RUM application ID(s) - comma-separated UUIDs for multi-app projects (e.g., ASO has 3 UUIDs) */
  datadog_rum: string | null;

  /** Datadog APM service name(s) - comma-separated service names */
  datadog_apm: string | null;

  /** ServiceNow application name(s) - comma-separated if multiple */
  servicenow: string | null;

  /** StatusPage component name(s) - comma-separated if multiple */
  statuspage?: string | null;

  /** Site24x7 monitor name(s) */
  site24x7?: string | null;

  /** OpsGenie service name(s) */
  opsgenie?: string | null;

  /** Qualys asset identifier(s) */
  qualys?: string | null;

  /** Alternative names/aliases for this project - used for fuzzy matching */
  synonyms: string[];
}

/**
 * Complete project mapping - keyed by canonical project name
 */
export type ProjectMappingConfig = Record<string, ProjectMappingEntry>;

/**
 * Type guard to validate if an object is a valid SnykMapping
 * Allows null values for orgID/projectID (means "not configured")
 */
export function isValidSnykMapping(obj: unknown): obj is SnykMapping {
  if (typeof obj !== "object" || obj === null) return false;
  const mapping = obj as Record<string, unknown>;

  // Allow null values (means "not configured for this project")
  const validOrgID = mapping.orgID === null || (typeof mapping.orgID === "string" && mapping.orgID.length > 0);
  const validProjectID = mapping.projectID === null || (typeof mapping.projectID === "string" && mapping.projectID.length > 0);

  return validOrgID && validProjectID;
}

/**
 * Type guard to validate if an object is a valid ProjectMappingEntry
 */
export function isValidProjectMappingEntry(
  obj: unknown
): obj is ProjectMappingEntry {
  if (typeof obj !== "object" || obj === null) return false;
  const entry = obj as Record<string, unknown>;

  // Required field: synonyms must be an array of strings
  if (!Array.isArray(entry.synonyms)) return false;
  if (!entry.synonyms.every((s) => typeof s === "string")) return false;

  // Optional fields: snyk must be null or array of valid SnykMappings
  if (entry.snyk !== null) {
    if (!Array.isArray(entry.snyk)) return false;
    if (!entry.snyk.every(isValidSnykMapping)) return false;
  }

  // Optional string fields
  const stringFields = [
    "jira",
    "jira_jql",
    "sonarqube",
    "datadog_rum",
    "datadog_apm",
    "servicenow",
    "statuspage",
    "site24x7",
    "opsgenie",
    "qualys",
  ];
  for (const field of stringFields) {
    if (field in entry && entry[field] !== null) {
      if (typeof entry[field] !== "string") return false;
    }
  }

  return true;
}

/**
 * Type guard to validate the entire ProjectMappingConfig
 */
export function isValidProjectMappingConfig(
  obj: unknown
): obj is ProjectMappingConfig {
  if (typeof obj !== "object" || obj === null) return false;

  for (const [key, value] of Object.entries(obj)) {
    if (typeof key !== "string") return false;
    if (!isValidProjectMappingEntry(value)) {
      console.warn(`Invalid project mapping entry for key: ${key}`);
      return false;
    }
  }

  return true;
}

/**
 * Load and validate project mapping from parsed JSON
 * Throws an error if validation fails
 */
export function parseProjectMapping(data: unknown): ProjectMappingConfig {
  if (!isValidProjectMappingConfig(data)) {
    throw new Error("Invalid project mapping configuration");
  }
  return data;
}
