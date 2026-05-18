/**
 * Data Import Job Scheduler API Endpoints
 *
 * Provides REST API for the Data Import Configuration UI.
 * Manages import tools, job configs, run history, snapshots, and custom tools.
 *
 * Endpoints:
 * - GET  /scheduler/stats                          - Dashboard stat cards
 * - GET  /scheduler/tools                          - List all active tools
 * - GET  /scheduler/configs                        - All job configs with tool metadata
 * - GET  /scheduler/configs/:toolKey               - Single job config
 * - PUT  /scheduler/configs/:toolKey               - Update job config (Save)
 * - POST /scheduler/configs/:toolKey/toggle        - Enable/disable toggle
 * - POST /scheduler/configs/:toolKey/reset         - Reset to defaults
 * - POST /scheduler/configs/:toolKey/run           - Trigger manual run (Run Now)
 * - POST /scheduler/run-all                        - Run All Active
 * - GET  /scheduler/runs                           - Run history (filtered, paginated)
 * - GET  /scheduler/export                         - Config JSON export
 * - POST /scheduler/snapshots/publish              - Publish config snapshot
 * - POST /scheduler/snapshots/rollback             - Rollback to version
 * - GET  /scheduler/snapshots                      - List snapshot versions
 * - POST /scheduler/tools/custom                   - Create custom tool (+ Add Job)
 * - DELETE /scheduler/tools/:toolKey               - Delete custom tool
 */

import { Hono } from "hono";
import { z } from "zod/v4";
import { describeRoute } from "hono-openapi";
import { extractJWTUser } from "./middleware/jwtAuth";
import { createRequestLogger } from "./middleware/requestLogger";
import { ImportJobSchedulerClient } from "../databases/ImportJobSchedulerClient";

const schedulerApi = new Hono();

// ============================================================================
// VALIDATION SCHEMAS
// ============================================================================

const UpdateConfigSchema = z.object({
  enabled: z.boolean().optional(),
  endpoint: z.string().optional(),
  auth_header_vault: z.string().nullable().optional(),
  auth_token_vault: z.string().nullable().optional(),
  frequency: z.enum(["one_time", "daily", "interval"]).optional(),
  interval_days: z.number().int().min(1).max(365).optional(),
  historical: z.boolean().optional(),
  date_start: z.string().nullable().optional(),
  date_end: z.string().nullable().optional(),
  projects: z.array(z.string()).optional(),
});

const CreateCustomToolSchema = z.object({
  tool_key: z.string().min(1).max(50),
  label: z.string().min(1).max(100),
  category: z.enum(["security", "quality", "project", "performance", "operational"]),
  description: z.string().optional().default("Custom data import job"),
  default_endpoint: z.string().optional().default("/api/v1/data"),
});

const PublishSnapshotSchema = z.object({
  description: z.string().optional().default("Config update"),
});

const RollbackSnapshotSchema = z.object({
  target_version: z.number().int().min(1),
});

// ============================================================================
// HELPERS
// ============================================================================

function getUserId(c: any): string {
  const jwtUser = c.get("jwtUser");
  return jwtUser?.email || jwtUser?.sub || "system";
}

// ============================================================================
// 1. GET /scheduler/stats — Dashboard stat cards
// ============================================================================

schedulerApi.get(
  "/scheduler/stats",
  createRequestLogger(),
  extractJWTUser(),
  describeRoute({
    tags: ["Scheduler"],
    summary: "Get dashboard stats",
    description: "Returns the 5 stat card values: total tools, custom tools, active jobs, successful runs, failed runs, total records imported.",
    responses: {
      200: { description: "Stats retrieved", content: { "application/json": { schema: { type: "object" } } } },
      500: { description: "Internal server error", content: { "application/json": { schema: { type: "object" } } } },
    },
  }),
  async (c) => {
    try {
      const client = ImportJobSchedulerClient.getInstance();
      const stats = await client.getStats();
      return c.json({ status: "success", data: stats });
    } catch (error: any) {
      console.error("[SchedulerAPI] Error getting stats:", error?.message?.substring(0, 200));
      return c.json({ status: "error", message: error.message || "Failed to get stats" }, 500);
    }
  }
);

// ============================================================================
// 2. GET /scheduler/tools — List all active tools
// ============================================================================

schedulerApi.get(
  "/scheduler/tools",
  createRequestLogger(),
  extractJWTUser(),
  describeRoute({
    tags: ["Scheduler"],
    summary: "List all active import tools",
    description: "Returns all tools from import_tools where is_active = true, grouped by category.",
    responses: {
      200: { description: "Tools retrieved", content: { "application/json": { schema: { type: "object" } } } },
      500: { description: "Internal server error", content: { "application/json": { schema: { type: "object" } } } },
    },
  }),
  async (c) => {
    try {
      const client = ImportJobSchedulerClient.getInstance();
      const tools = await client.getTools();
      return c.json({ status: "success", data: tools });
    } catch (error: any) {
      console.error("[SchedulerAPI] Error getting tools:", error?.message?.substring(0, 200));
      return c.json({ status: "error", message: error.message || "Failed to get tools" }, 500);
    }
  }
);

// ============================================================================
// 3. GET /scheduler/configs — All job configs with tool metadata
// ============================================================================

schedulerApi.get(
  "/scheduler/configs",
  createRequestLogger(),
  extractJWTUser(),
  describeRoute({
    tags: ["Scheduler"],
    summary: "Get all job configurations",
    description: "Returns all job configs joined with tool metadata. Powers the Job Configuration tab accordion.",
    responses: {
      200: { description: "Configs retrieved", content: { "application/json": { schema: { type: "object" } } } },
      500: { description: "Internal server error", content: { "application/json": { schema: { type: "object" } } } },
    },
  }),
  async (c) => {
    try {
      const client = ImportJobSchedulerClient.getInstance();
      const configs = await client.getConfigs();
      return c.json({ status: "success", data: configs });
    } catch (error: any) {
      console.error("[SchedulerAPI] Error getting configs:", error?.message?.substring(0, 200));
      return c.json({ status: "error", message: error.message || "Failed to get configs" }, 500);
    }
  }
);

// ============================================================================
// 4. GET /scheduler/configs/:toolKey — Single job config
// ============================================================================

schedulerApi.get(
  "/scheduler/configs/:toolKey",
  createRequestLogger(),
  extractJWTUser(),
  describeRoute({
    tags: ["Scheduler"],
    summary: "Get single job configuration",
    parameters: [
      { name: "toolKey", in: "path", required: true, schema: { type: "string" }, description: "Tool key (e.g. snyk, sonarqube)" },
    ],
    responses: {
      200: { description: "Config retrieved", content: { "application/json": { schema: { type: "object" } } } },
      404: { description: "Config not found", content: { "application/json": { schema: { type: "object" } } } },
      500: { description: "Internal server error", content: { "application/json": { schema: { type: "object" } } } },
    },
  }),
  async (c) => {
    try {
      const toolKey = c.req.param("toolKey");
      const client = ImportJobSchedulerClient.getInstance();
      const config = await client.getConfig(toolKey);

      if (!config) {
        return c.json({ status: "error", message: `Config not found for tool: ${toolKey}` }, 404);
      }

      return c.json({ status: "success", data: config });
    } catch (error: any) {
      console.error("[SchedulerAPI] Error getting config:", error?.message?.substring(0, 200));
      return c.json({ status: "error", message: error.message || "Failed to get config" }, 500);
    }
  }
);

// ============================================================================
// 5. PUT /scheduler/configs/:toolKey — Update job config (Save Configuration)
// ============================================================================

schedulerApi.put(
  "/scheduler/configs/:toolKey",
  createRequestLogger(),
  extractJWTUser(),
  describeRoute({
    tags: ["Scheduler"],
    summary: "Update job configuration",
    description: "Update one or more fields of a job config. Version is auto-incremented by DB trigger. Logs to audit trail.",
    parameters: [
      { name: "toolKey", in: "path", required: true, schema: { type: "string" } },
    ],
    requestBody: {
      required: true,
      content: {
        "application/json": {
          schema: {
            type: "object",
            properties: {
              enabled: { type: "boolean", description: "Enable or disable the job" },
              endpoint: { type: "string", description: "API endpoint URL" },
              auth_header_vault: { type: "string", nullable: true, description: "Vault reference for auth header" },
              auth_token_vault: { type: "string", nullable: true, description: "Vault reference for auth token" },
              frequency: { type: "string", enum: ["one_time", "daily", "interval"], description: "Run frequency" },
              interval_days: { type: "integer", minimum: 1, maximum: 365, description: "Interval in days (when frequency=interval)" },
              historical: { type: "boolean", description: "Fetch historical data" },
              date_start: { type: "string", nullable: true, description: "Start date (YYYY-MM-DD)" },
              date_end: { type: "string", nullable: true, description: "End date (YYYY-MM-DD)" },
              projects: { type: "array", items: { type: "string" }, description: "Project IDs to import" },
            },
          },
          example: {
            enabled: true,
            historical: true,
            date_start: "2025-10-01",
          },
        },
      },
    },
    responses: {
      200: { description: "Config updated", content: { "application/json": { schema: { type: "object" } } } },
      400: { description: "Validation error", content: { "application/json": { schema: { type: "object" } } } },
      404: { description: "Config not found", content: { "application/json": { schema: { type: "object" } } } },
      500: { description: "Internal server error", content: { "application/json": { schema: { type: "object" } } } },
    },
  }),
  async (c) => {
    try {
      const toolKey = c.req.param("toolKey");
      const rawBody = await c.req.json();
      const parseResult = UpdateConfigSchema.safeParse(rawBody);

      if (!parseResult.success) {
        return c.json({ status: "error", errors: parseResult.error.issues }, 400);
      }

      const userId = getUserId(c);
      const client = ImportJobSchedulerClient.getInstance();
      const result = await client.updateConfig(toolKey, parseResult.data, userId);

      return c.json({
        status: "success",
        data: result,
        message: `Configuration saved for ${toolKey}`,
      });
    } catch (error: any) {
      console.error("[SchedulerAPI] Error updating config:", error?.message?.substring(0, 200));

      if (error.message?.includes("not found")) {
        return c.json({ status: "error", message: error.message }, 404);
      }

      return c.json({ status: "error", message: error.message || "Failed to update config" }, 500);
    }
  }
);

// ============================================================================
// 6. POST /scheduler/configs/:toolKey/toggle — Enable/disable
// ============================================================================

schedulerApi.post(
  "/scheduler/configs/:toolKey/toggle",
  createRequestLogger(),
  extractJWTUser(),
  describeRoute({
    tags: ["Scheduler"],
    summary: "Toggle job enabled/disabled",
    parameters: [
      { name: "toolKey", in: "path", required: true, schema: { type: "string" } },
    ],
    responses: {
      200: { description: "Toggle successful", content: { "application/json": { schema: { type: "object" } } } },
      404: { description: "Config not found", content: { "application/json": { schema: { type: "object" } } } },
      500: { description: "Internal server error", content: { "application/json": { schema: { type: "object" } } } },
    },
  }),
  async (c) => {
    try {
      const toolKey = c.req.param("toolKey");
      const userId = getUserId(c);
      const client = ImportJobSchedulerClient.getInstance();
      const result = await client.toggleConfig(toolKey, userId);

      return c.json({
        status: "success",
        data: { tool_key: toolKey, enabled: result.enabled },
        message: `${toolKey} ${result.enabled ? "enabled" : "disabled"}`,
      });
    } catch (error: any) {
      console.error("[SchedulerAPI] Error toggling config:", error?.message?.substring(0, 200));

      if (error.message?.includes("not found")) {
        return c.json({ status: "error", message: error.message }, 404);
      }

      return c.json({ status: "error", message: error.message || "Failed to toggle config" }, 500);
    }
  }
);

// ============================================================================
// 7. POST /scheduler/configs/:toolKey/reset — Reset to defaults
// ============================================================================

schedulerApi.post(
  "/scheduler/configs/:toolKey/reset",
  createRequestLogger(),
  extractJWTUser(),
  describeRoute({
    tags: ["Scheduler"],
    summary: "Reset job config to defaults",
    parameters: [
      { name: "toolKey", in: "path", required: true, schema: { type: "string" } },
    ],
    responses: {
      200: { description: "Reset successful", content: { "application/json": { schema: { type: "object" } } } },
      404: { description: "Config not found", content: { "application/json": { schema: { type: "object" } } } },
      500: { description: "Internal server error", content: { "application/json": { schema: { type: "object" } } } },
    },
  }),
  async (c) => {
    try {
      const toolKey = c.req.param("toolKey");
      const userId = getUserId(c);
      const client = ImportJobSchedulerClient.getInstance();
      const result = await client.resetConfig(toolKey, userId);

      return c.json({
        status: "success",
        data: result,
        message: `${toolKey} reset to defaults`,
      });
    } catch (error: any) {
      console.error("[SchedulerAPI] Error resetting config:", error?.message?.substring(0, 200));

      if (error.message?.includes("not found")) {
        return c.json({ status: "error", message: error.message }, 404);
      }

      return c.json({ status: "error", message: error.message || "Failed to reset config" }, 500);
    }
  }
);

// ============================================================================
// 8. POST /scheduler/configs/:toolKey/run — Run Now (manual trigger)
// ============================================================================

const SCHEDULER_DAEMON_URL = process.env.SCHEDULER_DAEMON_URL || "http://scheduler:8080";

schedulerApi.post(
  "/scheduler/configs/:toolKey/run",
  createRequestLogger(),
  extractJWTUser(),
  describeRoute({
    tags: ["Scheduler"],
    summary: "Trigger manual run",
    description: "Proxies to the scheduler daemon (port 8080) which creates a run record and executes the job immediately.",
    parameters: [
      { name: "toolKey", in: "path", required: true, schema: { type: "string" } },
    ],
    responses: {
      200: { description: "Run triggered", content: { "application/json": { schema: { type: "object" } } } },
      404: { description: "Tool not found", content: { "application/json": { schema: { type: "object" } } } },
      500: { description: "Internal server error", content: { "application/json": { schema: { type: "object" } } } },
    },
  }),
  async (c) => {
    try {
      const toolKey = c.req.param("toolKey");
      const userId = getUserId(c);

      const daemonRes = await fetch(`${SCHEDULER_DAEMON_URL}/jobs/${toolKey}/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ triggered_by: userId }),
      });

      const daemonJson = await daemonRes.json() as any;

      if (!daemonRes.ok) {
        return c.json(
          { status: "error", message: daemonJson?.detail || "Scheduler daemon error" },
          daemonRes.status as any
        );
      }

      return c.json({
        status: "success",
        data: { run_id: daemonJson.run_id, tool_key: toolKey },
        message: `Manual run triggered for ${toolKey}`,
      });
    } catch (error: any) {
      console.error("[SchedulerAPI] Error triggering run:", error?.message?.substring(0, 200));
      return c.json({ status: "error", message: error.message || "Failed to trigger run" }, 500);
    }
  }
);

// ============================================================================
// 9. POST /scheduler/run-all — Run All Active
// ============================================================================

schedulerApi.post(
  "/scheduler/run-all",
  createRequestLogger(),
  extractJWTUser(),
  describeRoute({
    tags: ["Scheduler"],
    summary: "Run all active jobs",
    description: "Proxies to the scheduler daemon which fires all enabled jobs immediately.",
    responses: {
      200: { description: "All runs triggered", content: { "application/json": { schema: { type: "object" } } } },
      500: { description: "Internal server error", content: { "application/json": { schema: { type: "object" } } } },
    },
  }),
  async (c) => {
    try {
      const userId = getUserId(c);

      const daemonRes = await fetch(`${SCHEDULER_DAEMON_URL}/jobs/run-all`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ triggered_by: userId }),
      });

      const daemonJson = await daemonRes.json() as any;

      if (!daemonRes.ok) {
        return c.json(
          { status: "error", message: daemonJson?.detail || "Scheduler daemon error" },
          daemonRes.status as any
        );
      }

      return c.json({
        status: "success",
        data: { runs_created: daemonJson.run_ids?.length ?? 0, runs: daemonJson.run_ids },
        message: `Triggered ${daemonJson.run_ids?.length ?? 0} active jobs`,
      });
    } catch (error: any) {
      console.error("[SchedulerAPI] Error running all:", error?.message?.substring(0, 200));
      return c.json({ status: "error", message: error.message || "Failed to run all" }, 500);
    }
  }
);

// ============================================================================
// 10. GET /scheduler/runs — Run history (filtered, paginated)
// ============================================================================

schedulerApi.get(
  "/scheduler/runs",
  createRequestLogger(),
  extractJWTUser(),
  describeRoute({
    tags: ["Scheduler"],
    summary: "Get run history",
    description: "Returns paginated run history with optional tool and status filters. Powers the Run History tab.",
    parameters: [
      { name: "tool", in: "query", required: false, schema: { type: "string" }, description: "Filter by tool_key (or 'all')" },
      { name: "status", in: "query", required: false, schema: { type: "string" }, description: "Filter by status (or 'all')" },
      { name: "limit", in: "query", required: false, schema: { type: "integer", default: 25 }, description: "Page size" },
      { name: "offset", in: "query", required: false, schema: { type: "integer", default: 0 }, description: "Offset" },
    ],
    responses: {
      200: { description: "Runs retrieved", content: { "application/json": { schema: { type: "object" } } } },
      500: { description: "Internal server error", content: { "application/json": { schema: { type: "object" } } } },
    },
  }),
  async (c) => {
    try {
      const tool = c.req.query("tool") || "all";
      const status = c.req.query("status") || "all";
      const limit = c.req.query("limit") ? parseInt(c.req.query("limit")!) : 25;
      const offset = c.req.query("offset") ? parseInt(c.req.query("offset")!) : 0;

      const client = ImportJobSchedulerClient.getInstance();
      const { runs, total } = await client.getRunHistory(tool, status, limit, offset);

      return c.json({
        status: "success",
        data: {
          runs,
          pagination: { total, limit, offset, pages: Math.ceil(total / limit) },
        },
      });
    } catch (error: any) {
      console.error("[SchedulerAPI] Error getting runs:", error?.message?.substring(0, 200));
      return c.json({ status: "error", message: error.message || "Failed to get runs" }, 500);
    }
  }
);

// ============================================================================
// 11. GET /scheduler/export — Config JSON export
// ============================================================================

schedulerApi.get(
  "/scheduler/export",
  createRequestLogger(),
  extractJWTUser(),
  describeRoute({
    tags: ["Scheduler"],
    summary: "Export config JSON",
    description: "Returns the complete job config document from v_import_config_export view. Powers the Config JSON tab.",
    responses: {
      200: { description: "Export retrieved", content: { "application/json": { schema: { type: "object" } } } },
      500: { description: "Internal server error", content: { "application/json": { schema: { type: "object" } } } },
    },
  }),
  async (c) => {
    try {
      const client = ImportJobSchedulerClient.getInstance();
      const config = await client.getExportConfig();
      return c.json({ status: "success", data: config });
    } catch (error: any) {
      console.error("[SchedulerAPI] Error exporting config:", error?.message?.substring(0, 200));
      return c.json({ status: "error", message: error.message || "Failed to export config" }, 500);
    }
  }
);

// ============================================================================
// 12. GET /scheduler/snapshots — List snapshot versions
// ============================================================================

schedulerApi.get(
  "/scheduler/snapshots",
  createRequestLogger(),
  extractJWTUser(),
  describeRoute({
    tags: ["Scheduler"],
    summary: "List config snapshots",
    description: "Returns versioned config snapshots ordered by version desc.",
    parameters: [
      { name: "limit", in: "query", required: false, schema: { type: "integer", default: 10 } },
    ],
    responses: {
      200: { description: "Snapshots retrieved", content: { "application/json": { schema: { type: "object" } } } },
      500: { description: "Internal server error", content: { "application/json": { schema: { type: "object" } } } },
    },
  }),
  async (c) => {
    try {
      const limit = c.req.query("limit") ? parseInt(c.req.query("limit")!) : 10;
      const client = ImportJobSchedulerClient.getInstance();
      const snapshots = await client.getSnapshots(limit);
      return c.json({ status: "success", data: snapshots });
    } catch (error: any) {
      console.error("[SchedulerAPI] Error getting snapshots:", error?.message?.substring(0, 200));
      return c.json({ status: "error", message: error.message || "Failed to get snapshots" }, 500);
    }
  }
);

// ============================================================================
// 13. POST /scheduler/snapshots/publish — Publish config snapshot
// ============================================================================

schedulerApi.post(
  "/scheduler/snapshots/publish",
  createRequestLogger(),
  extractJWTUser(),
  describeRoute({
    tags: ["Scheduler"],
    summary: "Publish config snapshot",
    description: "Generates a versioned JSONB snapshot from current normalized config. Called after saving configs.",
    requestBody: {
      required: true,
      content: {
        "application/json": {
          schema: {
            type: "object",
            properties: {
              description: { type: "string", description: "Snapshot description" },
            },
          },
          example: {
            description: "Config update",
          },
        },
      },
    },
    responses: {
      200: { description: "Snapshot published", content: { "application/json": { schema: { type: "object" } } } },
      400: { description: "Validation error", content: { "application/json": { schema: { type: "object" } } } },
      500: { description: "Internal server error", content: { "application/json": { schema: { type: "object" } } } },
    },
  }),
  async (c) => {
    try {
      const rawBody = await c.req.json();
      const parseResult = PublishSnapshotSchema.safeParse(rawBody);

      if (!parseResult.success) {
        return c.json({ status: "error", errors: parseResult.error.issues }, 400);
      }

      const userId = getUserId(c);
      const client = ImportJobSchedulerClient.getInstance();
      const version = await client.publishSnapshot(parseResult.data.description, userId);

      return c.json({
        status: "success",
        data: { version },
        message: `Config snapshot published as version ${version}`,
      });
    } catch (error: any) {
      console.error("[SchedulerAPI] Error publishing snapshot:", error?.message?.substring(0, 200));
      return c.json({ status: "error", message: error.message || "Failed to publish snapshot" }, 500);
    }
  }
);

// ============================================================================
// 14. POST /scheduler/snapshots/rollback — Rollback to version
// ============================================================================

schedulerApi.post(
  "/scheduler/snapshots/rollback",
  createRequestLogger(),
  extractJWTUser(),
  describeRoute({
    tags: ["Scheduler"],
    summary: "Rollback config to a previous version",
    description: "Restores a previous config snapshot version. Creates a new snapshot with the rolled-back content.",
    requestBody: {
      required: true,
      content: {
        "application/json": {
          schema: {
            type: "object",
            required: ["target_version"],
            properties: {
              target_version: { type: "integer", minimum: 1, description: "Version number to rollback to" },
            },
          },
          example: {
            target_version: 1,
          },
        },
      },
    },
    responses: {
      200: { description: "Rollback successful", content: { "application/json": { schema: { type: "object" } } } },
      400: { description: "Validation error", content: { "application/json": { schema: { type: "object" } } } },
      500: { description: "Internal server error", content: { "application/json": { schema: { type: "object" } } } },
    },
  }),
  async (c) => {
    try {
      const rawBody = await c.req.json();
      const parseResult = RollbackSnapshotSchema.safeParse(rawBody);

      if (!parseResult.success) {
        return c.json({ status: "error", errors: parseResult.error.issues }, 400);
      }

      const userId = getUserId(c);
      const client = ImportJobSchedulerClient.getInstance();
      const version = await client.rollbackSnapshot(parseResult.data.target_version, userId);

      return c.json({
        status: "success",
        data: { new_version: version, rolled_back_to: parseResult.data.target_version },
        message: `Config rolled back to version ${parseResult.data.target_version}`,
      });
    } catch (error: any) {
      console.error("[SchedulerAPI] Error rolling back:", error?.message?.substring(0, 200));

      if (error.message?.includes("not found")) {
        return c.json({ status: "error", message: error.message }, 404);
      }

      return c.json({ status: "error", message: error.message || "Failed to rollback" }, 500);
    }
  }
);

// ============================================================================
// 15. POST /scheduler/tools/custom — Create custom tool (+ Add Job)
// ============================================================================

schedulerApi.post(
  "/scheduler/tools/custom",
  createRequestLogger(),
  extractJWTUser(),
  describeRoute({
    tags: ["Scheduler"],
    summary: "Create custom import tool",
    description: "Creates a new custom tool via the '+ Add Job' form. Auto-creates a disabled job config entry.",
    requestBody: {
      required: true,
      content: {
        "application/json": {
          schema: {
            type: "object",
            required: ["tool_key", "label", "category"],
            properties: {
              tool_key: { type: "string", minLength: 1, maxLength: 50, description: "Unique tool identifier (e.g., my_custom_api)" },
              label: { type: "string", minLength: 1, maxLength: 100, description: "Display name (e.g., My Custom API)" },
              category: { type: "string", enum: ["security", "quality", "project", "performance", "operational"], description: "Tool category" },
              description: { type: "string", description: "Tool description" },
              default_endpoint: { type: "string", description: "Default API endpoint" },
            },
          },
          example: {
            tool_key: "my_custom_api",
            label: "My Custom API",
            category: "quality",
            description: "Custom data import job",
            default_endpoint: "/api/v1/data",
          },
        },
      },
    },
    responses: {
      200: { description: "Tool created", content: { "application/json": { schema: { type: "object" } } } },
      400: { description: "Validation error", content: { "application/json": { schema: { type: "object" } } } },
      500: { description: "Internal server error", content: { "application/json": { schema: { type: "object" } } } },
    },
  }),
  async (c) => {
    try {
      const rawBody = await c.req.json();
      const parseResult = CreateCustomToolSchema.safeParse(rawBody);

      if (!parseResult.success) {
        return c.json({ status: "error", errors: parseResult.error.issues }, 400);
      }

      const userId = getUserId(c);
      const data = parseResult.data;
      const client = ImportJobSchedulerClient.getInstance();
      const toolKey = await client.createCustomTool(
        data.tool_key,
        data.label,
        data.category,
        data.description,
        data.default_endpoint,
        userId
      );

      return c.json({
        status: "success",
        data: { tool_key: toolKey },
        message: `Custom tool "${data.label}" created`,
      });
    } catch (error: any) {
      console.error("[SchedulerAPI] Error creating tool:", error?.message?.substring(0, 200));

      if (error.message?.includes("already exists") || error.message?.includes("duplicate key")) {
        return c.json({ status: "error", message: `Tool key "${c.req.json?.tool_key}" already exists` }, 400);
      }

      return c.json({ status: "error", message: error.message || "Failed to create tool" }, 500);
    }
  }
);

// ============================================================================
// 16. DELETE /scheduler/tools/:toolKey — Delete custom tool
// ============================================================================

schedulerApi.delete(
  "/scheduler/tools/:toolKey",
  createRequestLogger(),
  extractJWTUser(),
  describeRoute({
    tags: ["Scheduler"],
    summary: "Delete custom tool",
    description: "Soft-deletes a custom tool (sets is_active=false). Built-in tools cannot be deleted.",
    parameters: [
      { name: "toolKey", in: "path", required: true, schema: { type: "string" } },
    ],
    responses: {
      200: { description: "Tool deleted", content: { "application/json": { schema: { type: "object" } } } },
      400: { description: "Cannot delete built-in tool", content: { "application/json": { schema: { type: "object" } } } },
      404: { description: "Tool not found", content: { "application/json": { schema: { type: "object" } } } },
      500: { description: "Internal server error", content: { "application/json": { schema: { type: "object" } } } },
    },
  }),
  async (c) => {
    try {
      const toolKey = c.req.param("toolKey");
      const userId = getUserId(c);
      const client = ImportJobSchedulerClient.getInstance();
      await client.deleteCustomTool(toolKey, userId);

      return c.json({
        status: "success",
        data: { tool_key: toolKey },
        message: `Tool "${toolKey}" deleted`,
      });
    } catch (error: any) {
      console.error("[SchedulerAPI] Error deleting tool:", error?.message?.substring(0, 200));

      if (error.message?.includes("not found")) {
        return c.json({ status: "error", message: error.message }, 404);
      }
      if (error.message?.includes("Cannot delete built-in")) {
        return c.json({ status: "error", message: error.message }, 400);
      }

      return c.json({ status: "error", message: error.message || "Failed to delete tool" }, 500);
    }
  }
);

// ============================================================================
// ALERT FRAMEWORK PROXY ROUTES
// Proxies all /scheduler/alerts/* requests to the Python scheduler daemon
// at http://scheduler:8080/alerts/*
//
// Auth: extractJWTUser() decodes the Okta JWT (already validated by Kong).
// The user's email is forwarded as X-User-ID to the FastAPI scheduler,
// which trusts this internal header on the Docker network.
// ============================================================================

/** Build headers for proxied alert requests — forwards user identity.
 *  Priority: JWT email (production) → X-User-ID header (dev/testing) → 401
 */
function alertProxyHeaders(c: any, extra?: Record<string, string>): Record<string, string> {
  const jwtUser = c.get("jwtUser");
  const uiEmail = c.req.query("X-User-ID");
  const userId = uiEmail || jwtUser?.email || jwtUser?.sub || c.req.header("X-User-ID") || "";
  if (!userId) throw new Error("UNAUTHORIZED");
  return { "X-User-ID": userId, ...extra };
}

// GET /scheduler/alerts/dashboard/:dashboardKey — Drawer payload (metrics + configs + scopes)
schedulerApi.get(
  "/scheduler/alerts/dashboard/:dashboardKey",
  createRequestLogger(),
  extractJWTUser(),
  describeRoute({
    tags: ["Alerts"],
    summary: "Get alert dashboard drawer payload",
    description: "Returns dashboard metadata, available scopes, metric definitions, and all current alert configs. Powers the bell icon drawer UI.",
    parameters: [
      { name: "X-User-ID", in: "header", required: true, schema: { type: "string" }, description: "User email (from JWT in production, manual in dev/Swagger)" },
      { name: "dashboardKey", in: "path", required: true, schema: { type: "string" }, description: "Dashboard key (e.g. code_quality)" },
    ],
    responses: {
      200: { description: "Drawer payload", content: { "application/json": { schema: { type: "object" } } } },
      404: { description: "Dashboard not found", content: { "application/json": { schema: { type: "object" } } } },
    },
  }),
  async (c) => {
    try {
      const dashboardKey = c.req.param("dashboardKey");
      const res = await fetch(`${SCHEDULER_DAEMON_URL}/alerts/dashboard/${dashboardKey}`, {
        headers: alertProxyHeaders(c),
      });
      const data = await res.json();
      if (!res.ok) return c.json(data, res.status as any);
      return c.json(data);
    } catch (error: any) {
      console.error("[AlertProxy] Error getting dashboard:", error?.message?.substring(0, 200));
      if (error?.message === "UNAUTHORIZED") return c.json({ detail: "Not authenticated — provide Authorization Bearer token or X-User-ID header" }, 401);
      return c.json({ detail: error.message || "Failed to reach scheduler" }, 502);
    }
  }
);

// GET /scheduler/alerts/configs/:metricKey — Get single alert config
schedulerApi.get(
  "/scheduler/alerts/configs/:metricKey",
  createRequestLogger(),
  extractJWTUser(),
  describeRoute({
    tags: ["Alerts"],
    summary: "Get alert config by metric key",
    parameters: [
      { name: "X-User-ID", in: "header", required: true, schema: { type: "string" }, description: "User email (from JWT in production, manual in dev/Swagger)" },
      { name: "metricKey", in: "path", required: true, schema: { type: "string" } },
      { name: "scope", in: "query", required: true, schema: { type: "string" }, description: "Project scope (e.g. sfdc, bookfairs us)" },
    ],
    responses: {
      200: { description: "Alert config", content: { "application/json": { schema: { type: "object" } } } },
      404: { description: "Not found", content: { "application/json": { schema: { type: "object" } } } },
    },
  }),
  async (c) => {
    try {
      const metricKey = c.req.param("metricKey");
      const scope = c.req.query("scope") || "";
      const res = await fetch(`${SCHEDULER_DAEMON_URL}/alerts/configs/${metricKey}?scope=${encodeURIComponent(scope)}`, {
        headers: alertProxyHeaders(c),
      });
      const data = await res.json();
      if (!res.ok) return c.json(data, res.status as any);
      return c.json(data);
    } catch (error: any) {
      console.error("[AlertProxy] Error getting config:", error?.message?.substring(0, 200));
      if (error?.message === "UNAUTHORIZED") return c.json({ detail: "Not authenticated — provide Authorization Bearer token or X-User-ID header" }, 401);
      return c.json({ detail: error.message || "Failed to reach scheduler" }, 502);
    }
  }
);

// PUT /scheduler/alerts/configs/:metricKey — Create or update alert rule
schedulerApi.put(
  "/scheduler/alerts/configs/:metricKey",
  createRequestLogger(),
  extractJWTUser(),
  describeRoute({
    tags: ["Alerts"],
    summary: "Upsert alert config (create or update)",
    description: "Create or update an alert rule. The combination of metric_key + scope is the unique key.",
    parameters: [
      { name: "X-User-ID", in: "header", required: true, schema: { type: "string" }, description: "User email (from JWT in production, manual in dev/Swagger)" },
      { name: "metricKey", in: "path", required: true, schema: { type: "string" } },
    ],
    requestBody: {
      required: true,
      content: {
        "application/json": {
          schema: {
            type: "object",
            required: ["metric_key", "dashboard_key", "display_name"],
            properties: {
              metric_key: { type: "string" },
              dashboard_key: { type: "string" },
              display_name: { type: "string" },
              scope: { type: "string", description: "Project scope (e.g. sfdc, bookfairs us)" },
              operator: { type: "string", enum: ["lt", "lte", "gt", "gte"], default: "gt" },
              threshold: { type: "number", default: 0 },
              eval_interval_min: { type: "integer", minimum: 1, maximum: 1440, default: 15 },
              cooldown_min: { type: "integer", minimum: 0, default: 60 },
              is_active: { type: "boolean", default: true },
              channels: { type: "object", description: "Channel toggles: {outlook, teams, text, annotet}" },
              condition_logic: { type: "string", enum: ["single", "and", "or"], default: "single", description: "How multiple conditions combine. 'single' = primary only. 'and'/'or' = evaluate primary + conditions list." },
              conditions: {
                type: "array",
                description: "Additional conditions (required when condition_logic is 'and' or 'or')",
                items: {
                  type: "object",
                  required: ["metric_key", "operator", "threshold"],
                  properties: {
                    metric_key: { type: "string", description: "Must be a valid metric_key for the same dashboard" },
                    operator: { type: "string", enum: ["lt", "lte", "gt", "gte", "eq"] },
                    threshold: { type: "number" },
                    sort_order: { type: "integer", default: 0 },
                  },
                },
              },
            },
          },
          examples: {
            single_condition: {
              summary: "Single condition alert (default)",
              value: {
                metric_key: "cq_code_coverage",
                dashboard_key: "code_quality",
                display_name: "Low Code Coverage Alert",
                scope: "your_project_scope",
                operator: "lt",
                threshold: 70,
                eval_interval_min: 15,
                cooldown_min: 60,
                is_active: true,
                channels: { outlook: false, teams: false, text: false, annotet: true },
              },
            },
            multi_condition_and: {
              summary: "Multi-condition alert (AND logic — all must trigger)",
              value: {
                metric_key: "cq_critical_defects",
                dashboard_key: "code_quality",
                display_name: "Quality Gate Failed",
                scope: "your_project_scope",
                operator: "gt",
                threshold: 5,
                condition_logic: "and",
                conditions: [
                  { metric_key: "cq_code_coverage", operator: "lt", threshold: 70, sort_order: 1 },
                  { metric_key: "cq_code_smells", operator: "gt", threshold: 100, sort_order: 2 },
                ],
                eval_interval_min: 15,
                cooldown_min: 60,
                is_active: true,
                channels: { outlook: true, teams: false, text: false, annotet: true },
              },
            },
            vulnerability_alert: {
              summary: "Vulnerability alert with multi-dimensional scope filters",
              value: {
                metric_key: "vuln_open_count",
                dashboard_key: "vulnerability",
                display_name: "Critical Windows 90+ Alert",
                scope: "All",
                operator: "gt",
                threshold: 100,
                eval_interval_min: 5,
                cooldown_min: 10,
                is_active: true,
                channels: { outlook: true, teams: false, text: false, annotet: true },
                scope_filters: {
                  platform: ["Windows Server"],
                  severity: ["Critical", "High"],
                  aging: ["90+ Days"],
                },
                window_months: 1,
                trend_unit: "pct_change",
              },
            },
          },
        },
      },
    },
    responses: {
      200: { description: "Alert config upserted", content: { "application/json": { schema: { type: "object" } } } },
      422: { description: "Validation error", content: { "application/json": { schema: { type: "object" } } } },
    },
  }),
  async (c) => {
    try {
      const metricKey = c.req.param("metricKey");
      const body = await c.req.json();
      const res = await fetch(`${SCHEDULER_DAEMON_URL}/alerts/configs/${metricKey}`, {
        method: "PUT",
        headers: alertProxyHeaders(c, { "Content-Type": "application/json" }),
        body: JSON.stringify(body),
      });
      const text = await res.text();
      try {
        const data = JSON.parse(text);
        if (!res.ok) return c.json(data, res.status as any);
        return c.json(data);
      } catch {
        console.error("[AlertProxy] Non-JSON response from scheduler:", res.status, text.substring(0, 500));
        return c.json({ detail: `Scheduler returned non-JSON (${res.status}): ${text.substring(0, 200)}` }, 502);
      }
    } catch (error: any) {
      console.error("[AlertProxy] Error upserting config:", error?.message?.substring(0, 200));
      if (error?.message === "UNAUTHORIZED") return c.json({ detail: "Not authenticated — provide Authorization Bearer token or X-User-ID header" }, 401);
      return c.json({ detail: error.message || "Failed to reach scheduler" }, 502);
    }
  }
);

// DELETE /scheduler/alerts/configs/:alertId — Delete alert config
schedulerApi.delete(
  "/scheduler/alerts/configs/:alertId",
  createRequestLogger(),
  extractJWTUser(),
  describeRoute({
    tags: ["Alerts"],
    summary: "Delete alert config by ID",
    parameters: [
      { name: "X-User-ID", in: "header", required: true, schema: { type: "string" }, description: "User email (from JWT in production, manual in dev/Swagger)" },
      { name: "alertId", in: "path", required: true, schema: { type: "integer" } },
    ],
    responses: {
      204: { description: "Deleted" },
      404: { description: "Not found", content: { "application/json": { schema: { type: "object" } } } },
    },
  }),
  async (c) => {
    try {
      const alertId = c.req.param("alertId");
      const res = await fetch(`${SCHEDULER_DAEMON_URL}/alerts/configs/${alertId}`, {
        method: "DELETE",
        headers: alertProxyHeaders(c),
      });
      if (res.status === 204) return c.body(null, 204);
      const data = await res.json();
      return c.json(data, res.status as any);
    } catch (error: any) {
      console.error("[AlertProxy] Error deleting config:", error?.message?.substring(0, 200));
      if (error?.message === "UNAUTHORIZED") return c.json({ detail: "Not authenticated — provide Authorization Bearer token or X-User-ID header" }, 401);
      return c.json({ detail: error.message || "Failed to reach scheduler" }, 502);
    }
  }
);

// PATCH /scheduler/alerts/dashboard/:dashboardKey/toggle — Master toggle for all dashboard alerts
schedulerApi.patch(
  "/scheduler/alerts/dashboard/:dashboardKey/toggle",
  createRequestLogger(),
  extractJWTUser(),
  describeRoute({
    tags: ["Alerts"],
    summary: "Toggle all alerts for a dashboard (master switch)",
    description: "Enables or disables ALL of the current user's alerts for a given dashboard. Powers the 'Enable Dashboard Alerts' toggle in the UI.",
    parameters: [
      { name: "X-User-ID", in: "header", required: true, schema: { type: "string" }, description: "User email (from JWT in production, manual in dev/Swagger)" },
      { name: "dashboardKey", in: "path", required: true, schema: { type: "string" }, description: "Dashboard key (e.g. code_quality)" },
      { name: "is_active", in: "query", required: true, schema: { type: "boolean" } },
    ],
    responses: {
      200: { description: "All alerts toggled", content: { "application/json": { schema: { type: "object" } } } },
    },
  }),
  async (c) => {
    try {
      const dashboardKey = c.req.param("dashboardKey");
      const isActive = c.req.query("is_active");
      const res = await fetch(`${SCHEDULER_DAEMON_URL}/alerts/dashboard/${dashboardKey}/toggle?is_active=${isActive}`, {
        method: "PATCH",
        headers: alertProxyHeaders(c),
      });
      const data = await res.json();
      if (!res.ok) return c.json(data, res.status as any);
      return c.json(data);
    } catch (error: any) {
      console.error("[AlertProxy] Error toggling dashboard alerts:", error?.message?.substring(0, 200));
      if (error?.message === "UNAUTHORIZED") return c.json({ detail: "Not authenticated — provide Authorization Bearer token or X-User-ID header" }, 401);
      return c.json({ detail: error.message || "Failed to reach scheduler" }, 502);
    }
  }
);

// PATCH /scheduler/alerts/configs/:alertId/toggle — Toggle active/paused
schedulerApi.patch(
  "/scheduler/alerts/configs/:alertId/toggle",
  createRequestLogger(),
  extractJWTUser(),
  describeRoute({
    tags: ["Alerts"],
    summary: "Toggle alert active/paused",
    parameters: [
      { name: "X-User-ID", in: "header", required: true, schema: { type: "string" }, description: "User email (from JWT in production, manual in dev/Swagger)" },
      { name: "alertId", in: "path", required: true, schema: { type: "integer" } },
      { name: "is_active", in: "query", required: true, schema: { type: "boolean" } },
    ],
    responses: {
      200: { description: "Toggled", content: { "application/json": { schema: { type: "object" } } } },
      404: { description: "Not found", content: { "application/json": { schema: { type: "object" } } } },
    },
  }),
  async (c) => {
    try {
      const alertId = c.req.param("alertId");
      const isActive = c.req.query("is_active");
      const res = await fetch(`${SCHEDULER_DAEMON_URL}/alerts/configs/${alertId}/toggle?is_active=${isActive}`, {
        method: "PATCH",
        headers: alertProxyHeaders(c),
      });
      const data = await res.json();
      if (!res.ok) return c.json(data, res.status as any);
      return c.json(data);
    } catch (error: any) {
      console.error("[AlertProxy] Error toggling alert:", error?.message?.substring(0, 200));
      if (error?.message === "UNAUTHORIZED") return c.json({ detail: "Not authenticated — provide Authorization Bearer token or X-User-ID header" }, 401);
      return c.json({ detail: error.message || "Failed to reach scheduler" }, 502);
    }
  }
);

// POST /scheduler/alerts/configs/:metricKey/evaluate — Evaluate with real data (no notification)
schedulerApi.post(
  "/scheduler/alerts/configs/:metricKey/evaluate",
  createRequestLogger(),
  extractJWTUser(),
  describeRoute({
    tags: ["Alerts"],
    summary: "Evaluate alert with real data (no notification sent)",
    description: "Runs real-time evaluation against the database and returns actual metric values. Works for both single-condition and multi-condition alerts. No notification is sent. UI uses this to display current values and trigger status.",
    parameters: [
      { name: "X-User-ID", in: "header", required: true, schema: { type: "string" }, description: "User email (from JWT in production, manual in dev/Swagger)" },
      { name: "metricKey", in: "path", required: true, schema: { type: "string" } },
      { name: "scope", in: "query", required: true, schema: { type: "string" }, description: "Project scope (e.g. sfdc, bookfairs us)" },
    ],
    responses: {
      200: {
        description: "Evaluation result with real metric values",
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                metric_key: { type: "string" },
                scope: { type: "string" },
                condition_logic: { type: "string", enum: ["single", "and", "or"] },
                triggered: { type: "boolean", description: "Overall alert triggered status" },
                error: { oneOf: [{ type: "string" }, { type: "object" }] },
                primary_condition: {
                  type: "object",
                  properties: {
                    metric_key: { type: "string" },
                    operator: { type: "string" },
                    threshold: { type: "number" },
                    current_value: { oneOf: [{ type: "number" }, { type: "object" }], description: "Real value from database" },
                    triggered: { type: "boolean" },
                  },
                },
                conditions: {
                  type: "array",
                  description: "Per-condition results (populated for multi-condition alerts)",
                  items: {
                    type: "object",
                    properties: {
                      metric_key: { type: "string" },
                      operator: { type: "string" },
                      threshold: { type: "number" },
                      current_value: { oneOf: [{ type: "number" }, { type: "object" }] },
                      triggered: { type: "boolean" },
                      error: { oneOf: [{ type: "string" }, { type: "object" }] },
                    },
                  },
                },
              },
            },
          },
        },
      },
      404: { description: "Config not found", content: { "application/json": { schema: { type: "object" } } } },
    },
  }),
  async (c) => {
    try {
      const metricKey = c.req.param("metricKey");
      const scope = c.req.query("scope") || "";
      const res = await fetch(`${SCHEDULER_DAEMON_URL}/alerts/configs/${metricKey}/evaluate?scope=${encodeURIComponent(scope)}`, {
        method: "POST",
        headers: alertProxyHeaders(c),
      });
      const data = await res.json();
      if (!res.ok) return c.json(data, res.status as any);
      return c.json(data);
    } catch (error: any) {
      console.error("[AlertProxy] Error evaluating alert:", error?.message?.substring(0, 200));
      if (error?.message === "UNAUTHORIZED") return c.json({ detail: "Not authenticated — provide Authorization Bearer token or X-User-ID header" }, 401);
      return c.json({ detail: error.message || "Failed to reach scheduler" }, 502);
    }
  }
);

// POST /scheduler/alerts/configs/:metricKey/test — Real evaluation + send notification
schedulerApi.post(
  "/scheduler/alerts/configs/:metricKey/test",
  createRequestLogger(),
  extractJWTUser(),
  describeRoute({
    tags: ["Alerts"],
    summary: "Evaluate with real data and send test notification",
    description: "Runs real-time evaluation against the database (same as /evaluate) AND dispatches a test notification to the current user. For multi-condition alerts, the email includes all condition results with real values.",
    parameters: [
      { name: "X-User-ID", in: "header", required: true, schema: { type: "string" }, description: "User email (from JWT in production, manual in dev/Swagger)" },
      { name: "metricKey", in: "path", required: true, schema: { type: "string" } },
      { name: "scope", in: "query", required: true, schema: { type: "string" }, description: "Project scope (e.g. sfdc, bookfairs us)" },
    ],
    responses: {
      200: {
        description: "Test dispatched with real evaluation results",
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                channels_fired: { type: "array", items: { type: "string" } },
                sent_to: { type: "object" },
                message: { type: "string" },
                real_evaluation: {
                  type: "object",
                  properties: {
                    condition_logic: { type: "string" },
                    triggered: { type: "boolean" },
                    primary_value: { oneOf: [{ type: "number" }, { type: "object" }] },
                    conditions: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: {
                          metric_key: { type: "string" },
                          operator: { type: "string" },
                          threshold: { type: "number" },
                          current_value: { oneOf: [{ type: "number" }, { type: "object" }] },
                          triggered: { type: "boolean" },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
      404: { description: "Config not found", content: { "application/json": { schema: { type: "object" } } } },
    },
  }),
  async (c) => {
    try {
      const metricKey = c.req.param("metricKey");
      const scope = c.req.query("scope") || "";
      const res = await fetch(`${SCHEDULER_DAEMON_URL}/alerts/configs/${metricKey}/test?scope=${encodeURIComponent(scope)}`, {
        method: "POST",
        headers: alertProxyHeaders(c),
      });
      const data = await res.json();
      if (!res.ok) return c.json(data, res.status as any);
      return c.json(data);
    } catch (error: any) {
      console.error("[AlertProxy] Error sending test:", error?.message?.substring(0, 200));
      if (error?.message === "UNAUTHORIZED") return c.json({ detail: "Not authenticated — provide Authorization Bearer token or X-User-ID header" }, 401);
      return c.json({ detail: error.message || "Failed to reach scheduler" }, 502);
    }
  }
);

// GET /scheduler/alerts/history — Paginated evaluation log
schedulerApi.get(
  "/scheduler/alerts/history",
  createRequestLogger(),
  extractJWTUser(),
  describeRoute({
    tags: ["Alerts"],
    summary: "Get alert evaluation history",
    description: "Returns paginated evaluation history from alert_notification_log. Filterable by dashboard, scope, outcome, metric_key.",
    parameters: [
      { name: "X-User-ID", in: "header", required: true, schema: { type: "string" }, description: "User email (from JWT in production, manual in dev/Swagger)" },
      { name: "dashboard", in: "query", required: false, schema: { type: "string" } },
      { name: "scope", in: "query", required: false, schema: { type: "string" } },
      { name: "outcome", in: "query", required: false, schema: { type: "string" } },
      { name: "metric_key", in: "query", required: false, schema: { type: "string" } },
      { name: "limit", in: "query", required: false, schema: { type: "integer", default: 25 } },
      { name: "offset", in: "query", required: false, schema: { type: "integer", default: 0 } },
    ],
    responses: {
      200: { description: "History page", content: { "application/json": { schema: { type: "object" } } } },
    },
  }),
  async (c) => {
    try {
      const params = new URLSearchParams();
      for (const key of ["dashboard", "scope", "outcome", "metric_key", "limit", "offset"]) {
        const val = c.req.query(key);
        if (val) params.set(key, val);
      }
      const res = await fetch(`${SCHEDULER_DAEMON_URL}/alerts/history?${params.toString()}`, {
        headers: alertProxyHeaders(c),
      });
      const data = await res.json();
      if (!res.ok) return c.json(data, res.status as any);
      return c.json(data);
    } catch (error: any) {
      console.error("[AlertProxy] Error getting history:", error?.message?.substring(0, 200));
      if (error?.message === "UNAUTHORIZED") return c.json({ detail: "Not authenticated — provide Authorization Bearer token or X-User-ID header" }, 401);
      return c.json({ detail: error.message || "Failed to reach scheduler" }, 502);
    }
  }
);

// GET /scheduler/alerts/channels — Get all channel configs
schedulerApi.get(
  "/scheduler/alerts/channels",
  createRequestLogger(),
  extractJWTUser(),
  describeRoute({
    tags: ["Alerts"],
    summary: "Get all notification channel configs",
    parameters: [
      { name: "X-User-ID", in: "header", required: true, schema: { type: "string" }, description: "User email (from JWT in production, manual in dev/Swagger)" },
    ],
    responses: {
      200: { description: "Channel configs", content: { "application/json": { schema: { type: "object" } } } },
    },
  }),
  async (c) => {
    try {
      const res = await fetch(`${SCHEDULER_DAEMON_URL}/alerts/channels`, {
        headers: alertProxyHeaders(c),
      });
      const data = await res.json();
      if (!res.ok) return c.json(data, res.status as any);
      return c.json(data);
    } catch (error: any) {
      console.error("[AlertProxy] Error getting channels:", error?.message?.substring(0, 200));
      if (error?.message === "UNAUTHORIZED") return c.json({ detail: "Not authenticated — provide Authorization Bearer token or X-User-ID header" }, 401);
      return c.json({ detail: error.message || "Failed to reach scheduler" }, 502);
    }
  }
);

// PUT /scheduler/alerts/channels/:channel — Upsert channel config
schedulerApi.put(
  "/scheduler/alerts/channels/:channel",
  createRequestLogger(),
  extractJWTUser(),
  describeRoute({
    tags: ["Alerts"],
    summary: "Upsert notification channel config",
    parameters: [
      { name: "X-User-ID", in: "header", required: true, schema: { type: "string" }, description: "User email (from JWT in production, manual in dev/Swagger)" },
      { name: "channel", in: "path", required: true, schema: { type: "string", enum: ["outlook", "teams", "text", "annotet"] } },
    ],
    requestBody: {
      required: true,
      content: {
        "application/json": {
          schema: {
            type: "object",
            required: ["enabled"],
            properties: {
              enabled: { type: "boolean" },
              vault_path: { type: "string" },
              config: { type: "object" },
            },
          },
        },
      },
    },
    responses: {
      200: { description: "Channel config upserted", content: { "application/json": { schema: { type: "object" } } } },
      422: { description: "Invalid channel", content: { "application/json": { schema: { type: "object" } } } },
    },
  }),
  async (c) => {
    try {
      const channel = c.req.param("channel");
      const body = await c.req.json();
      const res = await fetch(`${SCHEDULER_DAEMON_URL}/alerts/channels/${channel}`, {
        method: "PUT",
        headers: alertProxyHeaders(c, { "Content-Type": "application/json" }),
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) return c.json(data, res.status as any);
      return c.json(data);
    } catch (error: any) {
      console.error("[AlertProxy] Error upserting channel:", error?.message?.substring(0, 200));
      if (error?.message === "UNAUTHORIZED") return c.json({ detail: "Not authenticated — provide Authorization Bearer token or X-User-ID header" }, 401);
      return c.json({ detail: error.message || "Failed to reach scheduler" }, 502);
    }
  }
);

// GET /scheduler/alerts/profile — Current user's notification profile
schedulerApi.get(
  "/scheduler/alerts/profile",
  createRequestLogger(),
  extractJWTUser(),
  describeRoute({
    tags: ["Alerts"],
    summary: "Get current user's notification profile",
    parameters: [
      { name: "X-User-ID", in: "header", required: true, schema: { type: "string" }, description: "User email (from JWT in production, manual in dev/Swagger)" },
    ],
    responses: {
      200: { description: "User profile", content: { "application/json": { schema: { type: "object" } } } },
    },
  }),
  async (c) => {
    try {
      const res = await fetch(`${SCHEDULER_DAEMON_URL}/alerts/profile`, {
        headers: alertProxyHeaders(c),
      });
      const data = await res.json();
      if (!res.ok) return c.json(data, res.status as any);
      return c.json(data);
    } catch (error: any) {
      console.error("[AlertProxy] Error getting profile:", error?.message?.substring(0, 200));
      if (error?.message === "UNAUTHORIZED") return c.json({ detail: "Not authenticated — provide Authorization Bearer token or X-User-ID header" }, 401);
      return c.json({ detail: error.message || "Failed to reach scheduler" }, 502);
    }
  }
);

// PUT /scheduler/alerts/profile — Update notification contact details
schedulerApi.put(
  "/scheduler/alerts/profile",
  createRequestLogger(),
  extractJWTUser(),
  describeRoute({
    tags: ["Alerts"],
    summary: "Update notification contact details",
    parameters: [
      { name: "X-User-ID", in: "header", required: true, schema: { type: "string" }, description: "User email (from JWT in production, manual in dev/Swagger)" },
    ],
    requestBody: {
      required: true,
      content: {
        "application/json": {
          schema: {
            type: "object",
            properties: {
              email: { type: "string" },
              display_name: { type: "string" },
              teams_upn: { type: "string" },
              phone_number: { type: "string" },
            },
          },
        },
      },
    },
    responses: {
      200: { description: "Updated profile", content: { "application/json": { schema: { type: "object" } } } },
    },
  }),
  async (c) => {
    try {
      const body = await c.req.json();
      const res = await fetch(`${SCHEDULER_DAEMON_URL}/alerts/profile`, {
        method: "PUT",
        headers: alertProxyHeaders(c, { "Content-Type": "application/json" }),
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) return c.json(data, res.status as any);
      return c.json(data);
    } catch (error: any) {
      console.error("[AlertProxy] Error updating profile:", error?.message?.substring(0, 200));
      if (error?.message === "UNAUTHORIZED") return c.json({ detail: "Not authenticated — provide Authorization Bearer token or X-User-ID header" }, 401);
      return c.json({ detail: error.message || "Failed to reach scheduler" }, 502);
    }
  }
);

export default schedulerApi;
