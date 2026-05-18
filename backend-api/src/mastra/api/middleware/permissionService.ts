/**
 * Permission Service — Internal Helper Functions
 * ===============================================
 *
 * Internal functions for role-based access checks within the same process.
 * Abhik and any internal MCP server/function imports and calls these directly.
 *
 * NO HTTP endpoint needed — same instance, same codebase.
 *
 * Functions:
 * - getPermissionsForRole(role)         → full permissions object
 * - canAccessMcpServer(role, mcpServer) → true/false
 * - canUseFeature(role, feature)        → true/false
 */

import { opaClient } from "./opaClient";

// Canonical list of MCP server categories — must match opa/policies/data.json mcp_servers exactly.
// "infrastructure" and "security" are NOT real MCP servers — they are aliases resolved via
// COMPARISON_TO_BASE_MCP / DB_TOOL_TO_MCP in permissionGate.ts (infrastructure→vulnerability, security→snyk).
export const ALL_MCP_SERVERS = [
  "sprintdata",
  "quality",
  "functional",
  "performance",
  "vulnerability",
  "snyk",
  "operational",
  "umbrella",       // DNS Security (Cisco Umbrella)
  "sentinelone",    // Endpoint Security (SentinelOne EDR)
  "silverfort",     // Identity Security (Silverfort Service Account Protection)
];

function isOpaEnabled(): boolean {
  return (
    process.env.OPA_ENABLED?.toLowerCase().trim() === "true" ||
    process.env.OPA_ENABLED?.trim() === "1"
  );
}

/**
 * Get full permissions for a given role.
 *
 * Usage (Abhik calls this directly):
 *   import { getPermissionsForRole } from "./middleware/permissionService";
 *   const perms = await getPermissionsForRole("SSO_AnnotetPulse_CSecAdmin");
 *   // perms.mcp_servers → ["vulnerability", "snyk", "quality"]
 *   // perms.features    → ["what_if_modeling", "team_comparison"]
 *   // perms.domain      → "all"
 *   // perms.domains     → ["all"]
 */
export async function getPermissionsForRole(role: string): Promise<{
  role: string;
  mcp_servers: string[];
  features: string[];
  domain: string;
  domains: string[];
  source: string;
}> {
  if (!isOpaEnabled()) {
    return {
      role,
      mcp_servers: ALL_MCP_SERVERS,
      features: ["all"],
      domain: "all",
      domains: ["all"],
      source: "default",
    };
  }

  const authContext = await opaClient.getAuthorization({
    sub: `internal-${role}`,
    groups: [role],
  });

  if (!authContext.allow) {
    return {
      role,
      mcp_servers: [],
      features: [],
      domain: "none",
      domains: [],
      source: "opa",
    };
  }

  return {
    role,
    mcp_servers: authContext.mcpServers,
    features: authContext.features,
    domain: authContext.domain,
    domains: authContext.domains,
    source: "opa",
  };
}

/**
 * Check if a role has access to a specific MCP server.
 *
 * Usage:
 *   import { canAccessMcpServer } from "./middleware/permissionService";
 *   const allowed = await canAccessMcpServer("SSO_AnnotetPulse_CSecAdmin", "vulnerability");
 *   // allowed → true
 */
export async function canAccessMcpServer(
  role: string,
  mcpServer: string
): Promise<boolean> {
  if (!isOpaEnabled()) {
    return true; // OPA disabled — allow all
  }

  const authContext = await opaClient.getAuthorization({
    sub: `internal-${role}`,
    groups: [role],
  });

  return authContext.allow && authContext.mcpServers.includes(mcpServer);
}

/**
 * Check if a role has access to a specific feature.
 *
 * Usage:
 *   import { canUseFeature } from "./middleware/permissionService";
 *   const allowed = await canUseFeature("SSO_AnnotetPulse_CSecAdmin", "what_if_modeling");
 *   // allowed → true
 */
export async function canUseFeature(
  role: string,
  feature: string
): Promise<boolean> {
  if (!isOpaEnabled()) {
    return true; // OPA disabled — allow all
  }

  const authContext = await opaClient.getAuthorization({
    sub: `internal-${role}`,
    groups: [role],
  });

  if (!authContext.allow) return false;

  return (
    authContext.features.includes("all") ||
    authContext.features.includes(feature)
  );
}
