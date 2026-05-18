/**
 * Permission Gate — Chat API Authorization
 * ==========================================
 *
 * Resolves JWT groups into allowed MCP servers (metric categories),
 * then checks if the user's query category is permitted.
 *
 * Insertion point: AFTER pre-classification (which gives metricCategory)
 * and effectiveConversationId, BEFORE all downstream paths
 * (greeting, capability, cache, workflow).
 *
 * Controlled by PERMISSION_GATE_ENABLED env var (default: true).
 * Set PERMISSION_GATE_ENABLED=false to disable (escape hatch).
 */

import { opaClient } from "./opaClient";
import { ALL_MCP_SERVERS } from "./permissionService";
// getAllowedToolsList import removed — DB lookup replaced by hardcoded OPA map
import { getGreetingResponse, getCapabilityResponse } from "../../utils/preClassifier";

// BUG-14 FIX: COMPARISON_TO_BASE_MCP and resolveBaseMcpServer defined here (canonical location)
// instead of importing from opaAuthz.ts. opaAuthz.ts re-exports these for backward compat.

/**
 * Mapping from comparison metric categories to their base MCP server name.
 * OPA policies and permission gate define access at the base level (e.g. "sprintdata"),
 * so comparison categories must be mapped back for authorization checks.
 */
export const COMPARISON_TO_BASE_MCP: Record<string, string> = {
  teamcomparison: "sprintdata",
  performancecomparison: "performance",
  qualitycomparison: "quality",
  functionalcomparison: "functional",
  securitycomparison: "snyk",
  vulnerabilitycomparison: "vulnerability",
  operationalcomparison: "operational",
  infrastructurecomparison: "vulnerability", // D4 FIX: was "infrastructure" (not a real MCP server) — Qualys/WIZ serves infra queries
  // Direct Postgres Jira/ServiceNow demo tables — reuse Jira / ServiceNow RBAC buckets
  jira_data: "functional",
  servicenow_data: "operational",
  dynatrace: "operational", // Dynatrace logs/metrics use operational permissions
  datadog: "operational", // DataDog logs use operational permissions
  silverfort_data: "operational", // Silverfort alerts/auth logs use operational permissions
  itam_data: "operational", // ITAM assets/CIs use operational permissions
  jira_tickets: "functional", // Jira tickets use functional permissions
  // D3 FIX: Pre-classifier category aliases → real MCP servers
  // These are NOT real MCP servers but the pre-classifier may return them as metricCategory.
  infrastructure: "vulnerability",
  security: "snyk",
};

/**
 * Resolve a metric category to its base MCP server name for permission checks.
 * e.g. "teamcomparison" → "sprintdata", "quality" → "quality"
 */
export function resolveBaseMcpServer(metricCategory: string): string {
  return COMPARISON_TO_BASE_MCP[metricCategory] || metricCategory;
}

// ============================================================================
// Types
// ============================================================================

export interface ResolvedPermissions {
  allowedMcpServers: string[];
  resolvedRole: string;
  source: "opa" | "db" | "hardcoded" | "default" | "disabled";
  gateActive: boolean;
  dbTools?: string[] | null;  // C4 FIX: Raw DB tool list — avoids second getAllowedToolsList() call
}

export interface PermissionGateResult {
  allowed: boolean;
  permissions: ResolvedPermissions;
  denialResponse?: string;
  deniedCategory?: string;
}

// ============================================================================
// MCP Category Labels (human-readable)
// ============================================================================

const MCP_CATEGORY_LABELS: Record<string, string> = {
  performance: "Performance Monitoring (Datadog)",
  functional: "Defect Tracking (Jira)",
  quality: "Code Quality (SonarQube)",
  snyk: "Security Scanning (Snyk)",
  vulnerability: "Infrastructure Vulnerabilities (Qualys/WIZ)",
  operational: "Operations (ServiceNow, Statuspage, Site24x7, Opsgenie)",
  sprintdata: "Sprint & Agile Metrics",
  jira_data: "Jira records (direct database)",
  servicenow_data: "ServiceNow records (direct database)",
  umbrella: "DNS Security (Cisco Umbrella)",
  sentinelone: "Endpoint Security (SentinelOne)",
  silverfort: "Identity Security (Silverfort)",
};

// ============================================================================
// DB Tool → MCP Category Mapping
// ============================================================================

const DB_TOOL_TO_MCP: Record<string, string> = {
  // Tool-specific names → MCP category
  jira: "functional",
  snyk: "snyk",
  sonar: "quality",
  sonarqube: "quality",
  datadog: "performance",
  qualys: "vulnerability",
  wiz: "vulnerability",
  servicenow: "operational",
  statuspage: "operational",
  site24x7: "operational",
  opsgenie: "operational",
  sprint: "sprintdata",
  jira_data: "functional",
  servicenow_data: "operational",
  // BUG-9 FIX: Map "security" category to "snyk" (pre-classifier may return "security")
  security: "snyk",
  // Pass-through for values already in MCP format
  functional: "functional",
  performance: "performance",
  quality: "quality",
  operational: "operational",
  vulnerability: "vulnerability",
  infrastructure: "vulnerability", // D4 FIX: "infrastructure" is not a real MCP server — maps to vulnerability (Qualys/WIZ)
  sprintdata: "sprintdata",
  umbrella: "umbrella",
  sentinelone: "sentinelone",
  silverfort: "silverfort",
};

// ============================================================================
// Hardcoded OPA Group Permissions (replaces DB lookup when OPA is disabled)
// ============================================================================

/**
 * Hardcoded OPA group permissions — replaces DB lookup when OPA is disabled.
 * Source of truth: opa/policies/data.json
 * Keys are LOWERCASE for case-insensitive matching.
 *
 * UPDATE THIS MAP when opa/policies/data.json changes.
 */
const HARDCODED_GROUP_PERMISSIONS: Record<string, string[]> = {
  // Full SSO names (lowercase) — must match opa/policies/data.json exactly
  "sso_annotetpulse_admin":            ["sprintdata", "quality", "functional", "performance", "vulnerability", "snyk", "operational", "umbrella", "sentinelone", "silverfort"],  // Admin-tier: 10 servers
  "sso_annotetpulse_user":             ["sprintdata", "quality", "functional", "performance", "vulnerability", "snyk", "operational"],  // D1 FIX: User-tier — NO umbrella/sentinelone
  "sso_annotetpulse_sprintadmin":      ["sprintdata"],
  "sso_annotetpulse_sprintuser":       ["sprintdata"],
  "sso_annotetpulse_csecadmin":        ["vulnerability", "snyk", "quality", "umbrella", "sentinelone", "silverfort"],  // Admin-tier: has umbrella/sentinelone/silverfort
  "sso_annotetpulse_csecuser":         ["vulnerability", "snyk", "quality"],  // D1 FIX: User-tier — NO umbrella/sentinelone
  "sso_annotetpulse_qaadmin":          ["quality", "functional", "performance", "snyk", "umbrella", "sentinelone", "silverfort"],  // Admin-tier: has umbrella/sentinelone/silverfort
  "sso_annotetpulse_qauser":           ["quality", "functional", "performance", "snyk"],  // D1 FIX: User-tier — NO umbrella/sentinelone
  "sso_annotetpulse_qabackofficeuser": ["quality", "functional", "performance", "snyk"],  // D1 FIX: User-tier — NO umbrella/sentinelone
  "sso_annotet_admins":                ["sprintdata", "quality", "functional", "performance", "vulnerability", "snyk", "operational", "umbrella", "sentinelone", "silverfort"],  // Admin-tier: 10 servers
  "idp_super_admin":                   ["vulnerability", "snyk", "operational", "quality", "umbrella", "sentinelone", "silverfort"],  // Admin-tier: has umbrella/sentinelone/silverfort
  // Short names (user_role body param, lowercase) — must match their SSO counterparts above
  "admin":                             ["sprintdata", "quality", "functional", "performance", "vulnerability", "snyk", "operational", "umbrella", "sentinelone"],
  "qabackofficeuser":                  ["quality", "functional", "performance", "snyk"],  // D1 FIX: User-tier
  "qaadmin":                           ["quality", "functional", "performance", "snyk", "umbrella", "sentinelone"],
  "qauser":                            ["quality", "functional", "performance", "snyk"],  // D1 FIX: User-tier
  "csecadmin":                         ["vulnerability", "snyk", "quality", "umbrella", "sentinelone"],
  "csecuser":                          ["vulnerability", "snyk", "quality"],  // D1 FIX: User-tier
  "sprintadmin":                       ["sprintdata"],
  "sprintuser":                        ["sprintdata"],
  // Normalized DB role names — User-tier fallbacks (no umbrella/sentinelone)
  // D6 FIX: These are produced by normalizeOktaGroup() for unknown Okta groups.
  // They represent User-tier access — only the specific category, NOT admin-tier servers.
  "functional":                        ["functional"],
  "security":                          ["vulnerability", "snyk", "quality"],
  "infrastructure":                    ["vulnerability"],  // D4 FIX: "infrastructure" resolves to "vulnerability" (Qualys/WIZ)
  "operational":                       ["operational"],
  "performance":                       ["performance"],
  "vulnerability":                     ["vulnerability", "snyk"],
};

/**
 * Look up a role in the hardcoded OPA permissions map.
 * Tries: raw role → with SSO prefix → normalized role.
 */
function lookupHardcodedPermissions(rawRole: string, normalizedRole?: string): string[] | null {
  const lower = rawRole.toLowerCase().trim();

  // 1. Direct match (handles "QABackOfficeUser", "admin", "functional", full SSO names)
  if (HARDCODED_GROUP_PERMISSIONS[lower]) return HARDCODED_GROUP_PERMISSIONS[lower];

  // 2. With SSO prefix (handles "SprintUser" → "sso_annotetpulse_sprintuser")
  const withPrefix = `sso_annotetpulse_${lower}`;
  if (HARDCODED_GROUP_PERMISSIONS[withPrefix]) return HARDCODED_GROUP_PERMISSIONS[withPrefix];

  // 3. Normalized role if different from raw
  if (normalizedRole) {
    const normalizedLower = normalizedRole.toLowerCase().trim();
    if (normalizedLower !== lower && HARDCODED_GROUP_PERMISSIONS[normalizedLower]) {
      return HARDCODED_GROUP_PERMISSIONS[normalizedLower];
    }
  }

  return null;
}

// ============================================================================
// Okta Group Name Normalization
// ============================================================================

/**
 * Known DB role names. Used for direct-match fast path.
 */
const ALL_KNOWN_ROLES = [
  "admin",
  "functional",
  "security",
  "performance",
  "operational",
  "vulnerability",
  "quality",
  "sprintdata",
  "infrastructure", // BUG-M3 FIX: Was missing — normalizeOktaGroup() handles "infrastructure" keyword but it wasn't in this array
];

/**
 * Normalize Okta group names to DB role names.
 *
 * Okta groups:  "idp_super_admin", "SSO_AnnotetPulse_CSecAdmin", "SSO_AnnotetPulse_Functional"
 * DB roles:     "admin", "security", "functional"
 */
export function normalizeOktaGroup(oktaGroup: string): string {
  const lower = oktaGroup.toLowerCase().trim();

  // Direct match first (e.g., "admin", "functional", "security")
  if (ALL_KNOWN_ROLES.includes(lower)) return lower;

  // idp_ prefix pattern: "idp_super_admin" → "admin"
  if (lower.startsWith("idp_") && lower.includes("admin")) return "admin";

  // SSO_AnnotetPulse_ prefix pattern
  if (lower.includes("annotetpulse")) {
    if (lower.includes("csec") || lower.includes("security")) return "security";
    if (lower.includes("functional")) return "functional";
    if (lower.includes("admin")) return "admin";
    if (lower.includes("performance")) return "performance";
    if (lower.includes("operational")) return "operational";
  }

  // Generic keyword matching — more specific keywords BEFORE generic catch-all
  // BUG-13 FIX: "security"/"csec" and "functional"/"defect" checked before "admin"/"super"
  // to prevent e.g. "SSO_SecurityAdmin" matching "admin" instead of "security"
  if (lower.includes("security") || lower.includes("csec")) return "security";
  if (lower.includes("functional") || lower.includes("defect")) return "functional";
  // C1 FIX: Add missing role keywords (previously only admin/security/functional were matched)
  if (lower.includes("performance")) return "performance";
  if (lower.includes("operational") || lower.includes("operations")) return "operational";
  if (lower.includes("quality") || lower.includes("sonar")) return "quality";
  if (lower.includes("vulnerability") || lower.includes("qualys") || lower.includes("wiz")) return "vulnerability";
  if (lower.includes("infrastructure") || lower.includes("infra")) return "infrastructure";
  if (lower.includes("sprint") || lower.includes("agile")) return "sprintdata";
  // Admin/super catch-all LAST (most generic)
  if (lower.includes("admin") || lower.includes("super")) return "admin";

  // BUG-2 FIX: Log specific warning when normalization falls through.
  // The raw Okta group name will be used for DB lookup and likely return null (no match).
  console.warn(
    `[PermissionGate] normalizeOktaGroup: No normalization rule matched for "${oktaGroup}". ` +
    `Using raw value for DB lookup — this will likely fail. Add a mapping rule for this group.`
  );
  return oktaGroup; // fallback: try exact match against DB
}

// ============================================================================
// Core Functions
// ============================================================================

/**
 * Check if the permission gate is enabled via env var.
 * Default: true (gate ON). Set PERMISSION_GATE_ENABLED=false to disable (escape hatch).
 */
export function isPermissionGateEnabled(): boolean {
  const raw = process.env.PERMISSION_GATE_ENABLED?.toLowerCase().trim();
  // Gate is ON by default. Only disable if explicitly set to false/0.
  if (raw === "false" || raw === "0") return false;
  return true;
}

/**
 * NEW-BUG-5 / BUG-M2 FIX: Validate permission gate configuration at startup.
 * Logs a warning if OPA is enabled but JWT is disabled — this config causes
 * all OPA requests to fail with 401 (no JWT claims to evaluate).
 * Call this once from server startup (index.ts).
 */
export function validatePermissionConfig(): void {
  const opaEnabled =
    process.env.OPA_ENABLED?.toLowerCase().trim() === "true" ||
    process.env.OPA_ENABLED?.trim() === "1";
  const jwtEnabled =
    process.env.JWT_ENABLED?.toLowerCase().trim() === "true" ||
    process.env.JWT_ENABLED?.trim() === "1";
  const gateEnabled = isPermissionGateEnabled();

  if (opaEnabled && !jwtEnabled) {
    console.error(
      "[SECURITY WARNING] OPA_ENABLED=true but JWT_ENABLED is not true. " +
      "OPA requires JWT claims to function. All OPA requests will be denied with 401. " +
      "Either enable JWT (JWT_ENABLED=true) or disable OPA (OPA_ENABLED=false)."
    );
  }

  if (!gateEnabled) {
    console.warn(
      "[PermissionGate] PERMISSION_GATE_ENABLED=false — all users have unrestricted access. " +
      "This is acceptable for local development only."
    );
  }

  console.log(
    `[PermissionGate] Config: gate=${gateEnabled ? "ON" : "OFF"}, ` +
    `opa=${opaEnabled ? "ON" : "OFF"}, jwt=${jwtEnabled ? "ON" : "OFF"}`
  );
}

/**
 * Map DB tool names (from getAllowedToolsList) to MCP server categories.
 * Handles the "all" wildcard that admin role returns.
 */
export function mapDbToolsToMcpServers(dbTools: string[]): string[] {
  if (dbTools.includes("all")) return [...ALL_MCP_SERVERS];
  const mapped = new Set<string>();
  for (const tool of dbTools) {
    const mcp = DB_TOOL_TO_MCP[tool.toLowerCase().trim()];
    if (mcp) mapped.add(mcp);
  }
  return [...mapped];
}

/**
 * Resolve permissions from JWT groups, OPA, or DB fallback.
 *
 * Resolution order:
 * 1. Gate disabled → allow all (zero overhead)
 * 2. OPA enabled + groups exist → OPA authorization
 * 3. OPA disabled + groups exist → first group as role → DB lookup
 * 4. No groups → bodyRole fallback → DB lookup
 * 5. No groups + no bodyRole → allow all (backward compat)
 *
 * OPA errors: fail-closed (deny)
 * DB errors: fail-closed (deny all, log error)
 */
export async function resolvePermissions(
  jwtGroups: string[] | undefined,
  jwtEmail: string | undefined,
  bodyRole: string | undefined
): Promise<ResolvedPermissions> {
  // Gate disabled — zero overhead path
  if (!isPermissionGateEnabled()) {
    return {
      allowedMcpServers: [...ALL_MCP_SERVERS],
      resolvedRole: bodyRole || "SSO_AnnotetPulse_Admin",
      source: "disabled",
      gateActive: false,
      dbTools: null,  // C4: No DB call when gate disabled
    };
  }

  const groups = jwtGroups?.filter((g) => g && g.trim() !== "") || [];
  const isOpaEnabled =
    process.env.OPA_ENABLED?.toLowerCase().trim() === "true" ||
    process.env.OPA_ENABLED?.trim() === "1";

  // Path 1: OPA enabled + groups exist
  if (isOpaEnabled && groups.length > 0) {
    try {
      const authContext = await opaClient.getAuthorization({
        sub: jwtEmail || groups[0] || "",
        groups,
      });

      if (!authContext.allow) {
        console.log(
          `[PermissionGate] OPA DENIED: groups=[${groups.join(",")}]`
        );
        return {
          allowedMcpServers: [],
          resolvedRole: groups[0] || "",
          source: "opa",
          gateActive: true,
          dbTools: null,  // C4: OPA path, no DB call
        };
      }

      console.log(
        `[PermissionGate] OPA ALLOWED: mcpServers=[${authContext.mcpServers.join(",")}]`
      );
      return {
        allowedMcpServers: authContext.mcpServers,
        resolvedRole: groups[0] || "",
        source: "opa",
        gateActive: true,
        dbTools: null,  // C4: OPA path, no DB call
      };
    } catch (error) {
      // OPA error → fail-closed (deny)
      console.error("[PermissionGate] OPA error (fail-closed):", error);
      return {
        allowedMcpServers: [],
        resolvedRole: groups[0] || "",
        source: "opa",
        gateActive: true,
        dbTools: null,  // C4: OPA error path, no DB call
      };
    }
  }

  // Path 2: Hardcoded OPA map (replaces DB lookup)
  // BUG-C FIX: Try ALL JWT groups against hardcoded map (not just first).
  // Previous H4 fix (iterate all groups) was lost when DB path was replaced with hardcoded path.
  // A user with groups ["SSO_AnnotetPulse_NonExistent", "SSO_AnnotetPulse_Admin"] must match
  // the second group — taking only groups[0] would deny admin access.
  if (groups.length > 0) {
    for (const group of groups) {
      const normalized = normalizeOktaGroup(group);
      const perms = lookupHardcodedPermissions(group, normalized);
      if (perms) {
        console.log(
          `[PermissionGate] Hardcoded OPA: group="${group}" (normalized="${normalized}") ` +
          `matched from ${groups.length} groups → mcpServers=[${perms.join(",")}]`
        );
        return {
          allowedMcpServers: perms,
          resolvedRole: normalized,
          source: "hardcoded" as const,
          gateActive: true,
          dbTools: perms,
        };
      }
    }
    // No group matched hardcoded map — fall through to bodyRole or deny
    console.log(
      `[PermissionGate] No JWT group matched hardcoded map: [${groups.join(",")}]`
    );
  }

  // Fallback: use bodyRole param
  const rawRole = bodyRole;

  if (!rawRole) {
    // No groups matched + no bodyRole → allow all (backward compat)
    console.log(
      "[PermissionGate] No groups or bodyRole — allowing all (backward compat)"
    );
    return {
      allowedMcpServers: [...ALL_MCP_SERVERS],
      resolvedRole: "SSO_AnnotetPulse_Admin",
      source: "default",
      gateActive: true,
      dbTools: ["all"],  // C4: Backward compat = all tools
    };
  }

  const normalizedRole = normalizeOktaGroup(rawRole);
  const hardcodedServers = lookupHardcodedPermissions(rawRole, normalizedRole);

  if (hardcodedServers) {
    console.log(
      `[PermissionGate] Hardcoded OPA (bodyRole fallback): role="${rawRole}" → mcpServers=[${hardcodedServers.join(",")}]`
    );
    return {
      allowedMcpServers: hardcodedServers,
      resolvedRole: normalizedRole,
      source: "hardcoded",
      gateActive: true,
      dbTools: hardcodedServers,
    };
  }

  // Not found in hardcoded map → deny (fail-closed)
  console.log(
    `[PermissionGate] Role "${rawRole}" (normalized: "${normalizedRole}") not in hardcoded map — denying`
  );
  return {
    allowedMcpServers: [],
    resolvedRole: normalizedRole,
    source: "hardcoded",
    gateActive: true,
    dbTools: null,
  };
}

/**
 * Check if a metricCategory is allowed for the resolved permissions.
 * Pure/synchronous function.
 *
 * - Gate not active → always allowed
 * - metricCategory is null → allowed (unknown intent; downstream constrains)
 * - Resolves comparison categories (e.g. teamcomparison → sprintdata)
 */
export function checkPermission(
  permissions: ResolvedPermissions,
  metricCategory: string | null
): PermissionGateResult {
  // Gate not active → pass through
  if (!permissions.gateActive) {
    return { allowed: true, permissions };
  }

  // Null category (unknown intent) → allow through, downstream constrains
  if (!metricCategory) {
    return { allowed: true, permissions };
  }

  // Aggregate/non-MCP card names: allow if user has ANY permissions.
  // "all"/"dashboard" = full dashboard, "application_info" = CMDB metadata.
  // These don't map to a single MCP category — permit any authorized user.
  const lowerCategory = metricCategory.toLowerCase();
  if (
    lowerCategory === "all" ||
    lowerCategory === "dashboard" ||
    lowerCategory === "application_info"
  ) {
    if (permissions.allowedMcpServers.length > 0) {
      return { allowed: true, permissions };
    }
    return {
      allowed: false,
      permissions,
      denialResponse: generateDenialResponse(metricCategory, permissions.allowedMcpServers),
      deniedCategory: metricCategory,
    };
  }

  // Resolve comparison categories to base MCP server
  const resolvedCategory = resolveBaseMcpServer(metricCategory);

  // Check if the resolved category is in the user's allowed list
  if (permissions.allowedMcpServers.includes(resolvedCategory)) {
    return { allowed: true, permissions };
  }

  // Denied
  return {
    allowed: false,
    permissions,
    denialResponse: generateDenialResponse(
      resolvedCategory,
      permissions.allowedMcpServers
    ),
    deniedCategory: resolvedCategory,
  };
}

/**
 * Generate a user-friendly denial message listing what the user CAN access.
 */
export function generateDenialResponse(
  deniedCategory: string,
  allowedMcpServers: string[]
): string {
  const deniedLabel =
    MCP_CATEGORY_LABELS[deniedCategory] || deniedCategory;

  if (allowedMcpServers.length === 0) {
    return (
      `I'm sorry, but your current role does not have access to **${deniedLabel}** data.\n\n` +
      `You don't appear to have any monitoring service permissions. ` +
      `Please contact your administrator to request access.`
    );
  }

  const allowedLabels = allowedMcpServers
    .map((s) => MCP_CATEGORY_LABELS[s] || s)
    .filter(Boolean);

  const allowedList = allowedLabels.map((l) => `- ${l}`).join("\n");

  return (
    `I'm sorry, but your current role does not have access to **${deniedLabel}** data.\n\n` +
    `You have access to the following services:\n${allowedList}\n\n` +
    `Please contact your administrator if you need access to additional services.`
  );
}

// ============================================================================
// Filtered Greeting / Capability Responses
// ============================================================================

/** MCP server → service bullet for greeting responses */
const MCP_GREETING_BULLETS: Record<string, string> = {
  performance: "**Performance** - Datadog APM/RUM metrics, latency, P95/P99 analysis",
  functional: "**Defects** - Jira bugs, issues, sprint tracking",
  snyk: "**Security** - Snyk vulnerabilities, CVE/CWE analysis",
  vulnerability: "**Infrastructure Security** - Qualys/WIZ vulnerability findings",
  quality: "**Code Quality** - SonarQube analysis, technical debt, code smells",
  operational: "**Operations** - ServiceNow incidents, Statuspage status, Site24x7 monitoring",
  sprintdata: "**Sprint Metrics** - Velocity, burndown, commitment accuracy",
  umbrella: "**DNS Security** - Cisco Umbrella domain investigation, threat categories, activity reports",
  sentinelone: "**Endpoint Security** - SentinelOne EDR coverage, agent compliance, threat detection, CMDB workstation protection",
};

/**
 * Get greeting response filtered to only show services the user can access.
 */
export function getFilteredGreetingResponse(
  input: string,
  allowedMcpServers: string[]
): string {
  // If user has access to all or most services, use the standard response
  if (allowedMcpServers.length >= ALL_MCP_SERVERS.length) {
    return getGreetingResponse(input);
  }

  const bullets = allowedMcpServers
    .map((s) => MCP_GREETING_BULLETS[s])
    .filter(Boolean)
    .map((b) => `\u2022 ${b}`)
    .join("\n");

  const lower = input.toLowerCase().trim();

  // Match greeting type
  if (/^(thanks?|thank\s*you)\b/.test(lower)) {
    return "You're welcome! Let me know if you need anything else about your applications.";
  }
  if (/^(bye|goodbye|see\s*you|later|cheers|take\s*care)\b/.test(lower)) {
    return "Goodbye! Feel free to return anytime you need help with your applications.";
  }

  // Default hello/help with filtered services
  if (bullets) {
    return (
      `Hello! I'm your enterprise monitoring assistant. Based on your role, I can help you with:\n\n` +
      `${bullets}\n\n` +
      `What would you like to know about your applications?`
    );
  }

  // Fallback if no bullets match
  return getGreetingResponse(input);
}

/** MCP server → service row for capability table */
const MCP_SERVICE_ROWS: Record<string, string> = {
  performance: "| **Datadog** | P95 latency, page load times, error rates, request throughput |",
  functional: "| **Jira** | Bug counts by severity, defect status, sprint defects |",
  quality: "| **SonarQube** | Code bugs, code smells, vulnerabilities, quality ratings (A-E), coverage |",
  snyk: "| **Snyk** | CVE/CWE vulnerabilities, severity breakdown, fixable issues |",
  operational: "| **ServiceNow** | Incidents, change requests, emergency changes, CMDB metadata |\n| **Statuspage** | Outage history, incident details, scheduled maintenance |\n| **Site24x7** | Uptime percentage, response times, availability |\n| **Opsgenie** | Alert response time, resolution metrics, SLA performance |",
  vulnerability: "| **Qualys/WIZ** | Server vulnerabilities, severity breakdown, age analysis |",
  sprintdata: "| **Sprint Metrics** | Velocity, burndown, commitment accuracy, story points |",
  umbrella: "| **Cisco Umbrella** | Domain investigation, DNS activity, threat categories, security scores |",
  sentinelone: "| **SentinelOne** | Endpoint EDR coverage, agent version compliance, infected endpoints, CMDB gap analysis |",
};

/**
 * Get capability response filtered to only show services the user can access.
 * Returns null if input is not a capability query (same contract as getCapabilityResponse).
 */
export function getFilteredCapabilityResponse(
  input: string,
  allowedMcpServers: string[]
): string | null {
  // If user has full access, use the standard response
  if (allowedMcpServers.length >= ALL_MCP_SERVERS.length) {
    return getCapabilityResponse(input);
  }

  // Delegate to standard function first — returns null if not a capability query
  const standardResponse = getCapabilityResponse(input);
  if (!standardResponse) {
    return null;
  }

  // Build filtered services table
  const serviceRows = allowedMcpServers
    .map((s) => MCP_SERVICE_ROWS[s])
    .filter(Boolean)
    .join("\n");

  const servicesTable = serviceRows
    ? `## Available Monitoring Services\n\nBased on your role, you have access to:\n\n| Service | What I Can Query |\n|---------|------------------|\n${serviceRows}`
    : "";

  const parts: string[] = [
    `# Demo Application Insights Assistant\n\nI'm your **enterprise monitoring assistant** specialized in application performance, security posture, and operational health for Demo's technology portfolio.`,
  ];

  if (servicesTable) {
    parts.push(servicesTable);
  }

  parts.push(
    `---\n\n**Try asking about the services available to your role.**\nContact your administrator if you need access to additional services.`
  );

  return parts.join("\n\n");
}
