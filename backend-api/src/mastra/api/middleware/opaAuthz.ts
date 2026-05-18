/**
 * OPA Authorization Middleware for Hono
 * ======================================
 *
 * Hono middleware that enforces OPA policy decisions.
 * Equivalent of Raghu's dependencies.py (FastAPI Depends).
 *
 * Flow:
 * 1. Reads jwtUser from Hono context (set by extractJWTUser middleware)
 * 2. Calls OPA with user's groups to get authorization context
 * 3. Stores OPAAuthContext in Hono context for downstream handlers
 * 4. Returns 403 if user is not authorized
 *
 * Controlled by OPA_ENABLED env var (default: false).
 * When disabled, middleware passes through without any checks.
 */

import type { Context, Next } from "hono";
import { opaClient, type OPAAuthContext } from "./opaClient";

// Extend Hono's ContextVariableMap for type safety
declare module "hono" {
  interface ContextVariableMap {
    opaAuth?: OPAAuthContext;
  }
}

// BUG-14 FIX: Canonical definitions moved to permissionGate.ts.
// Re-exported here for backward compatibility with existing imports.
// Import for local use + re-export for external consumers.
import { COMPARISON_TO_BASE_MCP as _COMPARISON_TO_BASE_MCP, resolveBaseMcpServer } from "./permissionGate";
export { _COMPARISON_TO_BASE_MCP as COMPARISON_TO_BASE_MCP, resolveBaseMcpServer };

/**
 * Check if OPA enforcement is enabled.
 * Same pattern as JWT_ENABLED in jwtAuth.ts.
 */
function isOPAEnabled(): boolean {
  const raw = process.env.OPA_ENABLED?.toLowerCase().trim();
  return raw === "true" || raw === "1";
}

/**
 * OPA authorization middleware.
 *
 * Usage in Hono route:
 * ```typescript
 * cardsAPI.post("/get_all_metrics",
 *   extractJWTUser(),   // First: extract JWT
 *   enforceOPA(),       // Second: check OPA
 *   async (c) => { ... }
 * )
 * ```
 *
 * When OPA_ENABLED=false (default), this is a pass-through.
 * When OPA_ENABLED=true:
 * - Reads groups from jwtUser context
 * - Calls OPA for authorization
 * - Stores auth context in c.get("opaAuth")
 * - Returns 403 if not authorized
 */
export function enforceOPA() {
  return async (ctx: Context, next: Next) => {
    if (!isOPAEnabled()) {
      // OPA disabled — pass through (backward compatible)
      return await next();
    }

    // Get JWT user from context (set by extractJWTUser middleware)
    const jwtUser = ctx.get("jwtUser");

    if (!jwtUser) {
      // No JWT user — OPA cannot evaluate without identity
      // If JWT is also disabled, this means no auth at all
      console.warn(
        "[OPA] No JWT user in context. OPA requires JWT_ENABLED=true. Denying request."
      );
      return ctx.json(
        {
          status: "error",
          error:
            "Authentication required. OPA authorization needs JWT_ENABLED=true.",
        },
        401
      );
    }

    const groups = jwtUser.groups || [];

    if (groups.length === 0) {
      console.warn(
        `[OPA] User ${jwtUser.email} has no groups in JWT. Denying request.`
      );
      return ctx.json(
        {
          status: "error",
          error:
            "Access denied: No authorization groups found in your token. Contact your administrator.",
        },
        403
      );
    }

    // Call OPA for authorization decision
    const authContext = await opaClient.getAuthorization({
      sub: jwtUser.email,
      groups,
    });

    // Store in context for downstream handlers
    ctx.set("opaAuth", authContext);

    if (!authContext.allow) {
      console.log(
        `[OPA] DENIED: User ${jwtUser.email} with groups [${groups.join(",")}] is not authorized`
      );
      return ctx.json(
        {
          status: "error",
          error:
            "Access denied: Your role does not have permission to use this service.",
          groups,
        },
        403
      );
    }

    console.log(
      `[OPA] ALLOWED: User ${jwtUser.email}, mcpServers=[${authContext.mcpServers.join(",")}]`
    );

    return await next();
  };
}

/**
 * Check if the user's OPA auth context allows access to a specific metric category.
 * Handles comparison category → base MCP server mapping.
 *
 * @param opaAuth - OPA auth context from c.get("opaAuth")
 * @param metricCategory - The metric category to check (e.g. "vulnerability", "teamcomparison")
 * @returns true if allowed, false if denied
 */
export function isMetricCategoryAllowed(
  opaAuth: OPAAuthContext | undefined,
  metricCategory: string
): boolean {
  // If OPA is not active (no auth context), allow everything (backward compatible)
  if (!opaAuth) return true;

  const baseMcp = resolveBaseMcpServer(metricCategory);
  return opaAuth.mcpServers.includes(baseMcp);
}
