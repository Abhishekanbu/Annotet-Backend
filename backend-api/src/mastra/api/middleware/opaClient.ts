/**
 * OPA (Open Policy Agent) Client
 * ================================
 *
 * TypeScript client for querying OPA authorization decisions.
 * Translates Raghu's opa_client.py into TypeScript using native fetch().
 *
 * OPA runs as a sidecar Docker container and exposes a REST API.
 * This client calls OPA to determine:
 * - Which MCP servers (metric categories) the user can access
 * - Which features the user can use
 * - Which domain the user is restricted to
 *
 * Controlled by OPA_ENABLED env var (default: false).
 */

/**
 * Authorization context returned from OPA.
 * Contains the user's permissions for the current request.
 */
export interface OPAAuthContext {
  /** Whether the user is authorized at all */
  allow: boolean;
  /** User identifier (from JWT sub claim) */
  userId: string;
  /** User's resolved groups (only valid groups from data.json) */
  groups: string[];
  /** Allowed MCP servers / metric categories (e.g. ["sprintdata", "quality"]) */
  mcpServers: string[];
  /** Allowed features (e.g. ["sprint_tracking", "code_quality"]) */
  features: string[];
  /** Domain scope: "all" or specific domain like "ecommerce" */
  domain: string;
  /** Specific domains list when user has multiple domain-scoped groups */
  domains: string[];
}

// H7 FIX: Removed dead OPAToolAuthResult interface (was only used by deleted checkToolAccess method)

/**
 * OPA Client — queries OPA REST API for authorization decisions.
 *
 * Uses native fetch() (Bun-native, zero dependencies).
 * Includes timeout protection (default 3s) to prevent OPA outages from blocking requests.
 */
export class OPAClient {
  private opaUrl: string;
  private timeoutMs: number;

  constructor() {
    this.opaUrl = process.env.OPA_URL || "http://opa:8181";
    this.timeoutMs = parseInt(process.env.OPA_TIMEOUT_MS || "3000", 10);
  }

  /**
   * Get full authorization context for a user.
   * Calls OPA's /v1/data/annotetpulse/authz/authorization endpoint.
   *
   * @param tokenClaims - JWT claims with sub (email) and groups array
   * @returns Full authorization context with allowed MCP servers, features, domain
   */
  async getAuthorization(tokenClaims: {
    sub: string;
    email?: string;
    groups: string[];
  }): Promise<OPAAuthContext> {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), this.timeoutMs);

      const response = await fetch(
        `${this.opaUrl}/v1/data/annotetpulse/authz/authorization`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            input: {
              token: {
                sub: tokenClaims.sub,
                email: tokenClaims.email || tokenClaims.sub,
                groups: tokenClaims.groups,
              },
            },
          }),
          signal: controller.signal,
        }
      );

      clearTimeout(timeout);

      if (!response.ok) {
        console.error(
          `[OPA] Authorization request failed: ${response.status} ${response.statusText}`
        );
        return this.denyAll(tokenClaims.sub);
      }

      const data = await response.json();
      const result = data?.result;

      if (!result) {
        console.error("[OPA] No result in authorization response");
        return this.denyAll(tokenClaims.sub);
      }

      const authContext: OPAAuthContext = {
        allow: result.allow ?? false,
        userId: result.user_id ?? tokenClaims.sub,
        groups: Array.isArray(result.groups) ? result.groups : [],
        mcpServers: Array.isArray(result.mcp_servers)
          ? result.mcp_servers
          : [],
        features: Array.isArray(result.features) ? result.features : [],
        domain: result.domain ?? "none",
        domains: Array.isArray(result.domains) ? result.domains : [],
      };

      console.log(
        `[OPA] Authorization: allow=${authContext.allow}, groups=[${authContext.groups.join(",")}], ` +
          `mcpServers=[${authContext.mcpServers.join(",")}], domain=${authContext.domain}`
      );

      return authContext;
    } catch (error: any) {
      if (error.name === "AbortError") {
        console.error(
          `[OPA] Authorization request timed out after ${this.timeoutMs}ms`
        );
      } else {
        console.error(`[OPA] Authorization request error: ${error.message}`);
      }
      return this.denyAll(tokenClaims.sub);
    }
  }

  // H7 FIX: Removed dead checkToolAccess() method — never called anywhere in codebase.
  // OPA tool-level authorization is handled by getAuthorization() + permissionGate.ts instead.

  /**
   * Health check — verifies OPA is reachable.
   */
  async isHealthy(): Promise<boolean> {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 2000);
      const response = await fetch(`${this.opaUrl}/health`, {
        signal: controller.signal,
      });
      clearTimeout(timeout);
      return response.ok;
    } catch {
      return false;
    }
  }

  /**
   * Returns a deny-all context (used when OPA is unreachable or returns errors).
   */
  private denyAll(userId: string): OPAAuthContext {
    return {
      allow: false,
      userId,
      groups: [],
      mcpServers: [],
      features: [],
      domain: "none",
      domains: [],
    };
  }
}

/** Singleton OPA client instance */
export const opaClient = new OPAClient();
