/**
 * Permissions API — User Authorization Endpoints
 * ================================================
 *
 * Equivalent of Raghu's main.py (FastAPI permission endpoints).
 *
 * Endpoints:
 * - GET /api/me/permissions    — Returns current user's full permission set
 * - GET /api/me/can-access/:mcp_server — Checks if user can access a specific MCP server
 * - GET /api/me/can-use/:feature — Checks if user can use a specific feature
 *
 * Frontend endpoints (GET /api/me/*) require Kong JWT.
 * For internal role-based checks within the same process, use permissionService.ts.
 */

import { Hono } from "hono";
import { describeRoute } from "hono-openapi";
import { extractJWTUser } from "./middleware/jwtAuth";
import { enforceOPA } from "./middleware/opaAuthz";
import { opaClient } from "./middleware/opaClient";
import { ALL_MCP_SERVERS } from "./middleware/permissionService";
import { PermissionPolicyClient } from "../databases/PermissionPolicyClient";

const permissionsApi = new Hono();

/**
 * GET /api/me/permissions
 *
 * Returns the current user's full permission context from OPA.
 */
permissionsApi.get(
  "/me/permissions",
  describeRoute({
    tags: ["Permissions"],
    summary: "Get current user's full permission set",
    description: `
**Returns the current user's full authorization context from OPA (Open Policy Agent).**

## How It Works
- When **OPA_ENABLED=false** (default): Returns full access to all 9 MCP servers
- When **OPA_ENABLED=true**: Reads JWT groups from Okta token, queries OPA for role-based permissions

## Authentication
- Requires \`Authorization: Bearer <okta-jwt>\` header when JWT_ENABLED=true
- Without JWT, returns \`user_id: "unknown"\` with full access

## Response Fields
- **user_id**: User email from JWT
- **groups**: Okta groups from JWT (e.g., ["director_sprint"])
- **mcp_servers**: Allowed metric categories (e.g., ["sprintdata", "quality"])
- **features**: Allowed features (e.g., ["sprint_tracking", "velocity_analysis"])
- **domain**: Access domain scope ("all" or specific like "ecommerce")
- **domains**: Array of all allowed domains
- **opa_enabled**: Whether OPA enforcement is active

## Example Response (OPA disabled)
\`\`\`json
{
  "user_id": "unknown",
  "groups": [],
  "mcp_servers": ["sprintdata","quality","functional","performance","vulnerability","snyk","operational","umbrella","sentinelone"],
  "features": ["all"],
  "domain": "all",
  "domains": ["all"],
  "opa_enabled": false
}
\`\`\`

## Example Response (OPA enabled, director_sprint role)
\`\`\`json
{
  "user_id": "user@demo.com",
  "groups": ["director_sprint"],
  "mcp_servers": ["sprintdata"],
  "features": ["sprint_tracking", "velocity_analysis", "sprint_comparison"],
  "domain": "all",
  "domains": ["all"],
  "opa_enabled": true
}
\`\`\`
    `.trim(),
    responses: {
      200: {
        description: "User's full permission context",
        content: {
          "application/json": {
            schema: { type: "object" },
            example: {
              user_id: "user@demo.com",
              groups: ["director_sprint"],
              mcp_servers: ["sprintdata"],
              features: ["sprint_tracking", "velocity_analysis", "sprint_comparison"],
              domain: "all",
              domains: ["all"],
              opa_enabled: true,
            },
          },
        },
      },
      401: {
        description: "Authentication required (OPA enabled but no JWT)",
        content: {
          "application/json": {
            schema: { type: "object" },
            example: {
              status: "error",
              error: "Authentication required. OPA authorization needs JWT_ENABLED=true.",
            },
          },
        },
      },
      403: {
        description: "Access denied (no valid groups in JWT)",
        content: {
          "application/json": {
            schema: { type: "object" },
            example: {
              status: "error",
              error: "Access denied: No authorization groups found in your token.",
            },
          },
        },
      },
    },
  }),
  extractJWTUser(),
  enforceOPA(),
  async (c) => {
    const opaAuth = c.get("opaAuth");
    const jwtUser = c.get("jwtUser");

    if (!opaAuth) {
      // OPA disabled — return full access indicator (all 9 canonical MCP servers)
      return c.json({
        user_id: jwtUser?.email || "unknown",
        groups: jwtUser?.groups || [],
        mcp_servers: [...ALL_MCP_SERVERS],
        features: ["all"],
        domain: "all",
        domains: ["all"],
        opa_enabled: false,
      });
    }

    return c.json({
      user_id: opaAuth.userId,
      groups: opaAuth.groups,
      mcp_servers: opaAuth.mcpServers,
      features: opaAuth.features,
      domain: opaAuth.domain,
      domains: opaAuth.domains,
      opa_enabled: true,
    });
  }
);

/**
 * GET /api/me/can-access/:mcp_server
 *
 * Checks if the current user can access a specific MCP server (metric category).
 */
permissionsApi.get(
  "/me/can-access/:mcp_server",
  describeRoute({
    tags: ["Permissions"],
    summary: "Check if user can access a specific MCP server",
    description: `
**Checks if the current user has access to a specific MCP server (metric category).**

## MCP Server Names
| Server | Description |
|--------|-------------|
| sprintdata | Sprint/velocity metrics |
| quality | Code quality (SonarQube) |
| functional | Functional defects (Jira) |
| performance | Performance metrics |
| vulnerability | Vulnerability data (Qualys/WIZ) |
| snyk | Snyk security scanning |
| operational | Operational metrics (ServiceNow, Statuspage, Site24x7, Opsgenie) |
| umbrella | DNS Security (Cisco Umbrella) |
| sentinelone | Endpoint Security (SentinelOne EDR) |

## Example
\`\`\`
GET /api/me/can-access/vulnerability
\`\`\`

**Response (allowed)**:
\`\`\`json
{ "mcp_server": "vulnerability", "allowed": true, "domain": "all", "opa_enabled": true }
\`\`\`

**Response (denied)**:
\`\`\`json
{ "mcp_server": "vulnerability", "allowed": false, "domain": null, "opa_enabled": true }
\`\`\`
    `.trim(),
    responses: {
      200: {
        description: "Access check result",
        content: {
          "application/json": {
            schema: { type: "object" },
            example: {
              mcp_server: "vulnerability",
              allowed: true,
              domain: "all",
              opa_enabled: true,
            },
          },
        },
      },
      401: {
        description: "Authentication required",
        content: { "application/json": { schema: { type: "object" } } },
      },
      403: {
        description: "Access denied",
        content: { "application/json": { schema: { type: "object" } } },
      },
    },
  }),
  extractJWTUser(),
  enforceOPA(),
  async (c) => {
    const mcpServer = c.req.param("mcp_server");
    const opaAuth = c.get("opaAuth");

    if (!opaAuth) {
      // OPA disabled — allow everything
      return c.json({
        mcp_server: mcpServer,
        allowed: true,
        domain: "all",
        opa_enabled: false,
      });
    }

    const allowed = opaAuth.mcpServers.includes(mcpServer);
    return c.json({
      mcp_server: mcpServer,
      allowed,
      domain: allowed ? opaAuth.domain : null,
      opa_enabled: true,
    });
  }
);

/**
 * GET /api/me/can-use/:feature
 *
 * Checks if the current user can use a specific feature.
 */
permissionsApi.get(
  "/me/can-use/:feature",
  describeRoute({
    tags: ["Permissions"],
    summary: "Check if user can use a specific feature",
    description: `
**Checks if the current user has access to a specific feature.**

## Common Features
- sprint_tracking, velocity_analysis, sprint_comparison
- code_quality_analysis, sonarqube_metrics
- functional_defect_analysis, jira_metrics
- performance_analysis, performance_comparison
- vulnerability_analysis, vulnerability_remediation
- snyk_analysis
- operational_metrics, datadog_monitoring

## Example
\`\`\`
GET /api/me/can-use/vulnerability_analysis
\`\`\`

**Response**:
\`\`\`json
{ "feature": "vulnerability_analysis", "allowed": true, "opa_enabled": true }
\`\`\`
    `.trim(),
    responses: {
      200: {
        description: "Feature access check result",
        content: {
          "application/json": {
            schema: { type: "object" },
            example: {
              feature: "vulnerability_analysis",
              allowed: true,
              opa_enabled: true,
            },
          },
        },
      },
      401: {
        description: "Authentication required",
        content: { "application/json": { schema: { type: "object" } } },
      },
      403: {
        description: "Access denied",
        content: { "application/json": { schema: { type: "object" } } },
      },
    },
  }),
  extractJWTUser(),
  enforceOPA(),
  async (c) => {
    const feature = c.req.param("feature");
    const opaAuth = c.get("opaAuth");

    if (!opaAuth) {
      // OPA disabled — allow everything
      return c.json({
        feature,
        allowed: true,
        opa_enabled: false,
      });
    }

    const allowed = opaAuth.features.includes(feature);
    return c.json({
      feature,
      allowed,
      opa_enabled: true,
    });
  }
);

/**
 * GET /api/health/opa
 *
 * Health check for OPA connectivity.
 * Does not require authentication.
 */
permissionsApi.get(
  "/health/opa",
  describeRoute({
    tags: ["Permissions"],
    summary: "OPA health check",
    description: `
**Health check for OPA (Open Policy Agent) connectivity.**

No authentication required. Use this to verify OPA is running and reachable.

## Responses
- **OPA disabled**: \`{ "status": "disabled", "opa_enabled": false }\`
- **OPA healthy**: \`{ "status": "healthy", "opa_enabled": true, "opa_url": "http://opa:8181" }\`
- **OPA unhealthy**: \`{ "status": "unhealthy", "opa_enabled": true }\` (HTTP 503)
    `.trim(),
    responses: {
      200: {
        description: "OPA is disabled or healthy",
        content: {
          "application/json": {
            schema: { type: "object" },
            example: {
              status: "disabled",
              opa_enabled: false,
              message: "OPA is not enabled. Set OPA_ENABLED=true to activate.",
            },
          },
        },
      },
      503: {
        description: "OPA is enabled but unhealthy",
        content: {
          "application/json": {
            schema: { type: "object" },
            example: {
              status: "unhealthy",
              opa_enabled: true,
              opa_url: "http://opa:8181",
            },
          },
        },
      },
    },
  }),
  async (c) => {
    const opaEnabled =
      process.env.OPA_ENABLED?.toLowerCase().trim() === "true" ||
      process.env.OPA_ENABLED?.trim() === "1";

    if (!opaEnabled) {
      return c.json({
        status: "disabled",
        opa_enabled: false,
        message: "OPA is not enabled. Set OPA_ENABLED=true to activate.",
      });
    }

    const healthy = await opaClient.isHealthy();
    return c.json(
      {
        status: healthy ? "healthy" : "unhealthy",
        opa_enabled: true,
        opa_url: process.env.OPA_URL || "http://opa:8181",
      },
      healthy ? 200 : 503
    );
  }
);

// =============================================================================
// ADMIN ENDPOINTS — Permission Policy CRUD
// =============================================================================
// These endpoints allow the Permission Management Console UI to persist
// role/permission changes to PostgreSQL and sync them to OPA.

const policyClient = PermissionPolicyClient.getInstance();

// Initialize the table on first import (non-blocking)
policyClient.initializeTable().catch((err) => {
  console.warn(`[PermissionsApi] Table init failed: ${err.message}`);
});

/**
 * GET /api/admin/policy
 *
 * Returns the full permission policy from the database.
 * Falls back to null if no policy has been saved yet (UI uses its defaults).
 */
permissionsApi.get(
  "/admin/policy",
  describeRoute({
    tags: ["Admin Permissions"],
    summary: "Get full permission policy from database",
    description: `
**Returns the complete permission policy stored in the database.**

- If a policy has been saved, returns \`source: "database"\` with the full policy JSON
- If no policy exists yet, returns \`source: "none"\` with \`policy: null\` (UI should use its defaults)

## Example Response (policy exists)
\`\`\`json
{
  "status": "ok",
  "policy": {
    "group_permissions": { "SSO_AnnotetPulse_Admin": { ... } },
    "mcp_servers": { ... },
    "features": { ... },
    "domains": { ... }
  },
  "source": "database"
}
\`\`\`
    `.trim(),
    responses: {
      200: {
        description: "Policy retrieved successfully",
        content: {
          "application/json": {
            schema: { type: "object" },
            example: { status: "ok", policy: null, source: "none" },
          },
        },
      },
      500: {
        description: "Database error",
        content: {
          "application/json": {
            schema: { type: "object" },
            example: { status: "error", error: "connection refused" },
          },
        },
      },
    },
  }),
  async (c) => {
  try {
    const policy = await policyClient.getPolicy();
    return c.json({
      status: "ok",
      policy,
      source: policy ? "database" : "none",
    });
  } catch (error: any) {
    console.error(`[PermissionsApi] GET /admin/policy error: ${error.message}`);
    return c.json({ status: "error", error: error.message }, 500);
  }
});

/**
 * PUT /api/admin/policy
 *
 * Saves the full permission policy to the database and syncs to OPA.
 * Body: { policy: PermissionPolicy, updated_by?: string }
 */
permissionsApi.put(
  "/admin/policy",
  describeRoute({
    tags: ["Admin Permissions"],
    summary: "Save full permission policy to database + sync to OPA",
    description: `
**Saves the complete permission policy to PostgreSQL and optionally syncs to OPA.**

## Request Body
\`\`\`json
{
  "policy": {
    "group_permissions": {
      "SSO_AnnotetPulse_Admin": {
        "label": "Global Administrator",
        "description": "Full access to all data",
        "mcp_servers": ["sprintdata", "quality", "vulnerability"],
        "features": ["permission_management_console"],
        "domain": "all"
      }
    },
    "mcp_servers": { ... },
    "features": { ... },
    "domains": { ... }
  },
  "updated_by": "user@demo.com"
}
\`\`\`

## Behavior
- First save creates the row, subsequent saves update it (UPSERT)
- If OPA_ENABLED=true, pushes updated policy to OPA sidecar via PUT /v1/data
- Returns \`opaSynced: true/false\` to indicate OPA sync status
    `.trim(),
    requestBody: {
      required: true,
      content: {
        "application/json": {
          schema: {
            type: "object",
            required: ["policy"],
            properties: {
              policy: {
                type: "object",
                description: "The full permission policy object",
                properties: {
                  group_permissions: { type: "object", description: "Role-to-permission mappings" },
                  mcp_servers: { type: "object", description: "Available MCP servers" },
                  features: { type: "object", description: "Available features" },
                  domains: { type: "object", description: "Available domains" },
                },
              },
              updated_by: { type: "string", description: "Email of the user making the change" },
            },
          },
          example: {
            policy: {
              group_permissions: {
                SSO_AnnotetPulse_Admin: {
                  label: "Global Administrator",
                  description: "Full access to all data, features, servers, and domains",
                  mcp_servers: ["sprintdata", "quality", "functional", "performance", "vulnerability", "snyk", "operational", "umbrella", "sentinelone"],
                  features: ["permission_management_console", "overall_quality_score_calculator"],
                  domain: "all",
                },
              },
              mcp_servers: { sprintdata: { label: "Sprint Data", description: "Sprint/velocity metrics" } },
              features: { sprint_tracking: { label: "Sprint Tracking" } },
              domains: { all: { label: "All Domains" } },
            },
            updated_by: "user@demo.com",
          },
        },
      },
    },
    responses: {
      200: {
        description: "Policy saved successfully",
        content: {
          "application/json": {
            schema: { type: "object" },
            example: { status: "ok", success: true, opaSynced: false, message: "Policy saved successfully" },
          },
        },
      },
      400: {
        description: "Invalid request body",
        content: {
          "application/json": {
            schema: { type: "object" },
            example: { status: "error", error: "Policy must contain 'group_permissions' object" },
          },
        },
      },
      500: {
        description: "Database error",
        content: { "application/json": { schema: { type: "object" } } },
      },
    },
  }),
  async (c) => {
  try {
    const body = await c.req.json();
    const { policy, updated_by } = body;

    if (!policy || typeof policy !== "object") {
      return c.json({ status: "error", error: "Missing or invalid 'policy' in request body" }, 400);
    }

    // Validate required top-level keys
    if (!policy.group_permissions || typeof policy.group_permissions !== "object") {
      return c.json({ status: "error", error: "Policy must contain 'group_permissions' object" }, 400);
    }

    const result = await policyClient.savePolicy(policy, updated_by);
    return c.json({
      status: "ok",
      ...result,
      message: "Policy saved successfully",
    });
  } catch (error: any) {
    console.error(`[PermissionsApi] PUT /admin/policy error: ${error.message}`);
    return c.json({ status: "error", error: error.message }, 500);
  }
});

/**
 * PUT /api/admin/roles/:roleKey
 *
 * Save or update a single role's permissions.
 * Body: { label, description, mcp_servers, features, domain, updated_by? }
 */
permissionsApi.put(
  "/admin/roles/:roleKey",
  describeRoute({
    tags: ["Admin Permissions"],
    summary: "Save or update a single role's permissions",
    description: `
**Creates or updates a single role in the permission policy.**

Merges the role into the existing policy in the database.
If no policy exists yet, creates one with this role as the first entry.

## Path Parameter
- \`roleKey\` — The SSO group name (e.g., \`SSO_AnnotetPulse_Admin\`)

## Request Body
\`\`\`json
{
  "label": "Global Administrator",
  "description": "Full access to all data, features, servers, and domains",
  "mcp_servers": ["sprintdata", "quality", "functional", "performance", "vulnerability", "snyk", "operational", "umbrella", "sentinelone"],
  "features": ["permission_management_console", "overall_quality_score_calculator"],
  "domain": "all",
  "updated_by": "user@demo.com"
}
\`\`\`
    `.trim(),
    requestBody: {
      required: true,
      content: {
        "application/json": {
          schema: {
            type: "object",
            required: ["mcp_servers"],
            properties: {
              label: { type: "string", description: "Display name for the role" },
              description: { type: "string", description: "Role description" },
              mcp_servers: { type: "array", items: { type: "string" }, description: "Allowed MCP servers" },
              features: { type: "array", items: { type: "string" }, description: "Allowed features" },
              domain: { type: "string", description: "Domain scope (e.g., 'all', 'ecommerce')" },
              updated_by: { type: "string", description: "Email of the user making the change" },
            },
          },
          example: {
            label: "Global Administrator",
            description: "Full access to all data, features, servers, and domains",
            mcp_servers: ["sprintdata", "quality", "functional", "performance", "vulnerability", "snyk", "operational", "umbrella", "sentinelone"],
            features: ["permission_management_console", "overall_quality_score_calculator"],
            domain: "all",
            updated_by: "user@demo.com",
          },
        },
      },
    },
    responses: {
      200: {
        description: "Role saved successfully",
        content: {
          "application/json": {
            schema: { type: "object" },
            example: { status: "ok", success: true, opaSynced: false, message: "Role 'SSO_AnnotetPulse_Admin' saved successfully" },
          },
        },
      },
      400: {
        description: "Invalid request body",
        content: {
          "application/json": {
            schema: { type: "object" },
            example: { status: "error", error: "Role must contain 'mcp_servers' array" },
          },
        },
      },
      500: {
        description: "Database error",
        content: { "application/json": { schema: { type: "object" } } },
      },
    },
  }),
  async (c) => {
  try {
    const roleKey = c.req.param("roleKey");
    const body = await c.req.json();
    const { updated_by, ...roleData } = body;

    if (!roleData.mcp_servers || !Array.isArray(roleData.mcp_servers)) {
      return c.json({ status: "error", error: "Role must contain 'mcp_servers' array" }, 400);
    }

    const result = await policyClient.saveRole(roleKey, roleData, updated_by);
    return c.json({
      status: "ok",
      ...result,
      message: `Role '${roleKey}' saved successfully`,
    });
  } catch (error: any) {
    console.error(`[PermissionsApi] PUT /admin/roles error: ${error.message}`);
    return c.json({ status: "error", error: error.message }, 500);
  }
});

/**
 * DELETE /api/admin/roles/:roleKey
 *
 * Delete a role from the permission policy.
 */
permissionsApi.delete(
  "/admin/roles/:roleKey",
  describeRoute({
    tags: ["Admin Permissions"],
    summary: "Delete a role from the permission policy",
    description: `
**Removes a role from the permission policy in the database.**

- Removes the specified role key from \`group_permissions\`
- Saves the updated policy and syncs to OPA if enabled
- Returns 404 if no policy exists in the database yet

## Path Parameter
- \`roleKey\` — The SSO group name to delete (e.g., \`SSO_AnnotetPulse_QABackOfficeUser\`)

## Optional Request Body
\`\`\`json
{ "updated_by": "user@demo.com" }
\`\`\`
    `.trim(),
    requestBody: {
      required: false,
      content: {
        "application/json": {
          schema: {
            type: "object",
            properties: {
              updated_by: { type: "string", description: "Email of the user making the change" },
            },
          },
          example: {
            updated_by: "user@demo.com",
          },
        },
      },
    },
    responses: {
      200: {
        description: "Role deleted successfully",
        content: {
          "application/json": {
            schema: { type: "object" },
            example: { status: "ok", success: true, opaSynced: false, message: "Role 'SSO_AnnotetPulse_QABackOfficeUser' deleted successfully" },
          },
        },
      },
      404: {
        description: "No policy found to delete role from",
        content: {
          "application/json": {
            schema: { type: "object" },
            example: { status: "error", error: "No policy found to delete role from" },
          },
        },
      },
      500: {
        description: "Database error",
        content: { "application/json": { schema: { type: "object" } } },
      },
    },
  }),
  async (c) => {
  try {
    const roleKey = c.req.param("roleKey");
    const body = await c.req.json().catch(() => ({}));
    const { updated_by } = body as { updated_by?: string };

    const result = await policyClient.deleteRole(roleKey, updated_by);
    if (!result.success) {
      return c.json({ status: "error", error: "No policy found to delete role from" }, 404);
    }

    return c.json({
      status: "ok",
      ...result,
      message: `Role '${roleKey}' deleted successfully`,
    });
  } catch (error: any) {
    console.error(`[PermissionsApi] DELETE /admin/roles error: ${error.message}`);
    return c.json({ status: "error", error: error.message }, 500);
  }
});

export default permissionsApi;
