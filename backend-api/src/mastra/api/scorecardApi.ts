/**
 * Scorecard Config API Endpoints
 *
 * Provides REST API for saving, retrieving, restoring scorecard configurations.
 *
 * Endpoints:
 * - POST /sprint-score/submit          - Save scorecard config
 * - GET  /sprint-score/config/:type    - Get current config (cached)
 * - GET  /sprint-score/config/:type/history - Get config history
 * - POST /sprint-score/config/:type/restore/:historyId - Restore from history
 */

import { Hono } from "hono";
import { z } from "zod/v4";
import { describeRoute } from "hono-openapi";
import { extractJWTUser } from "./middleware/jwtAuth";
import { createRequestLogger } from "./middleware/requestLogger";
import {
  ScorecardConfigClient,
  VALID_SCORECARD_TYPES,
  type ScorecardType,
} from "../databases/ScorecardConfigClient";

const scorecardApi = new Hono();

// ============================================================================
// VALIDATION SCHEMAS
// ============================================================================

const ScorecardTypeEnum = z.enum([
  "sprintdata",
  "quality",
  "functional",
  "performance",
  "operational",
  "overall",
]);

/**
 * Submit schema — matches actual frontend output from generateFormulaOutput()
 * scorecard_type is REQUIRED to prevent data corruption across calculator pages
 */
const ScorecardSubmitSchema = z.object({
  scorecard_type: ScorecardTypeEnum,
  user_email: z.string().email().optional(),
  config: z.record(z.string(), z.any()),
});

// ============================================================================
// HELPERS
// ============================================================================

function isValidScorecardType(type: string): type is ScorecardType {
  return VALID_SCORECARD_TYPES.includes(type as ScorecardType);
}

// ============================================================================
// ENDPOINT 1: POST /sprint-score/submit — Save scorecard config
// ============================================================================

scorecardApi.post(
  "/sprint-score/submit",
  createRequestLogger(),
  extractJWTUser(),
  describeRoute({
    tags: ["Scorecard"],
    summary: "Save scorecard configuration",
    description: `Save or update a scorecard configuration. Requires \`scorecard_type\` to identify which calculator the config belongs to.

**Valid scorecard types:** sprintdata, quality, functional, performance, operational, overall

**Cache:** Invalidates cached config on save. Next GET will re-fetch from DB.

**History:** DB trigger automatically saves old config to history before overwriting.`,
    requestBody: {
      required: true,
      content: {
        "application/json": {
          schema: {
            type: "object",
            required: ["scorecard_type", "config"],
            properties: {
              scorecard_type: { type: "string", enum: ["sprintdata", "quality", "functional", "performance", "operational", "overall"] },
              user_email: { type: "string", format: "email", description: "Email of the user submitting the config" },
              config: {
                type: "object",
                properties: {
                  name: { type: "string" },
                  version: { type: "string" },
                  configuration: {
                    type: "object",
                    description: "Flexible configuration object — structure varies by scorecard type",
                  },
                },
              },
            },
          },
          example: {
            scorecard_type: "sprintdata",
            user_email: "john.doe@demo.com",
            config: {
              name: "Sprint Performance Score Formula",
              version: "1.0",
              configuration: {
                dimension_weights: { consistency: 0.25, velocity: 0.25, accuracy: 0.20, balance: 0.15, focus: 0.15 },
                thresholds: { consistency_variance: { excellent_max: 5, good_max: 10, fair_max: 20 } },
                options: { team_size_normalization: true, rolling_average_smoothing: false },
                grade_thresholds: { A: 90, B: 80, C: 70, D: 60 },
              },
            },
          },
        },
      },
    },
    responses: {
      200: { description: "Config saved successfully", content: { "application/json": { schema: { type: "object" } } } },
      400: { description: "Validation error (missing scorecard_type or invalid config)", content: { "application/json": { schema: { type: "object" } } } },
      500: { description: "Internal server error", content: { "application/json": { schema: { type: "object" } } } },
    },
  }),
  async (c) => {
    try {
      const rawBody = await c.req.json();
      const parseResult = ScorecardSubmitSchema.safeParse(rawBody);
      if (!parseResult.success) {
        return c.json({ status: "error", errors: parseResult.error.issues }, 400);
      }
      const body = parseResult.data;
      const jwtUser = c.get("jwtUser");

      // Get user email: body > JWT > fallback
      const userEmail = body.user_email || jwtUser?.email || "unknown";

      const client = ScorecardConfigClient.getInstance();
      const result = await client.saveConfig(
        body.scorecard_type,
        body.config as Record<string, unknown>,
        userEmail
      );

      console.log(
        `[ScorecardAPI] Config saved: type=${body.scorecard_type}, by=${userEmail}`
      );

      return c.json({
        status: "success",
        scorecard_type: result.scorecard_type,
        updated_at: result.updated_at,
      });
    } catch (error: any) {
      console.error("[ScorecardAPI] Error saving config:", error?.message?.substring(0, 200));
      return c.json(
        { status: "error", message: error.message || "Failed to save config" },
        500
      );
    }
  }
);

// ============================================================================
// ENDPOINT 2: GET /sprint-score/config/:type — Get current config (cached)
// ============================================================================

scorecardApi.get(
  "/sprint-score/config/:type",
  createRequestLogger(),
  extractJWTUser(),
  describeRoute({
    tags: ["Scorecard"],
    summary: "Get scorecard configuration",
    description: `Retrieve the current scorecard configuration for a given type. Uses 15-minute cache (CardCacheClient).

**Valid types:** sprintdata, quality, functional, performance, operational, overall

**Cache behavior:**
- First call: cache MISS → queries DB → caches result (15min TTL)
- Subsequent calls: cache HIT → returns cached data
- After save/restore: cache invalidated → next call re-fetches from DB`,
    parameters: [
      { name: "type", in: "path", required: true, schema: { type: "string", enum: ["sprintdata", "quality", "functional", "performance", "operational", "overall"] }, description: "Scorecard type" },
    ],
    responses: {
      200: { description: "Config retrieved (or null if not found)", content: { "application/json": { schema: { type: "object" } } } },
      400: { description: "Invalid scorecard type", content: { "application/json": { schema: { type: "object" } } } },
      500: { description: "Internal server error", content: { "application/json": { schema: { type: "object" } } } },
    },
  }),
  async (c) => {
    try {
      const type = c.req.param("type");

      if (!isValidScorecardType(type)) {
        return c.json(
          {
            status: "error",
            message: `Invalid scorecard type: ${type}. Valid types: ${VALID_SCORECARD_TYPES.join(", ")}`,
          },
          400
        );
      }

      const client = ScorecardConfigClient.getInstance();
      const config = await client.getConfig(type);

      if (!config) {
        return c.json(
          {
            status: "success",
            data: null,
            message: `No config found for scorecard type: ${type}`,
          },
          200
        );
      }

      return c.json({
        status: "success",
        data: {
          scorecard_type: config.scorecard_type,
          config: config.config,
          updated_by: config.updated_by,
          updated_at: config.updated_at,
        },
      });
    } catch (error: any) {
      console.error("[ScorecardAPI] Error getting config:", error?.message?.substring(0, 200));
      return c.json(
        { status: "error", message: error.message || "Failed to get config" },
        500
      );
    }
  }
);

// ============================================================================
// ENDPOINT 3: GET /sprint-score/config/:type/history — Get config history
// ============================================================================

scorecardApi.get(
  "/sprint-score/config/:type/history",
  createRequestLogger(),
  extractJWTUser(),
  describeRoute({
    tags: ["Scorecard"],
    summary: "Get scorecard config history",
    description: `Retrieve the change history for a scorecard configuration. Each time a config is updated, the old version is automatically saved to history by a DB trigger.

**Not cached** — admin-only, infrequent access.`,
    parameters: [
      { name: "type", in: "path", required: true, schema: { type: "string", enum: ["sprintdata", "quality", "functional", "performance", "operational", "overall"] }, description: "Scorecard type" },
      { name: "limit", in: "query", required: false, schema: { type: "integer", default: 10 }, description: "Max results to return" },
      { name: "offset", in: "query", required: false, schema: { type: "integer", default: 0 }, description: "Number of results to skip" },
    ],
    responses: {
      200: { description: "History retrieved successfully", content: { "application/json": { schema: { type: "object" } } } },
      400: { description: "Invalid scorecard type", content: { "application/json": { schema: { type: "object" } } } },
      500: { description: "Internal server error", content: { "application/json": { schema: { type: "object" } } } },
    },
  }),
  async (c) => {
    try {
      const type = c.req.param("type");

      if (!isValidScorecardType(type)) {
        return c.json(
          {
            status: "error",
            message: `Invalid scorecard type: ${type}. Valid types: ${VALID_SCORECARD_TYPES.join(", ")}`,
          },
          400
        );
      }

      const limit = c.req.query("limit") ? parseInt(c.req.query("limit")!) : 10;
      const offset = c.req.query("offset") ? parseInt(c.req.query("offset")!) : 0;

      const client = ScorecardConfigClient.getInstance();
      const history = await client.getHistory(type, limit, offset);

      return c.json({
        status: "success",
        data: {
          scorecard_type: type,
          history,
        },
      });
    } catch (error: any) {
      console.error("[ScorecardAPI] Error getting history:", error?.message?.substring(0, 200));
      return c.json(
        { status: "error", message: error.message || "Failed to get history" },
        500
      );
    }
  }
);

// ============================================================================
// ENDPOINT 4: POST /sprint-score/config/:type/restore/:historyId — Restore
// ============================================================================

scorecardApi.post(
  "/sprint-score/config/:type/restore/:historyId",
  createRequestLogger(),
  extractJWTUser(),
  describeRoute({
    tags: ["Scorecard"],
    summary: "Restore scorecard config from history",
    description: `Restore a previous scorecard configuration from the history table. The current config is automatically saved to history before being overwritten (via DB trigger).

**Cache:** Invalidates cached config after restore.`,
    parameters: [
      { name: "type", in: "path", required: true, schema: { type: "string", enum: ["sprintdata", "quality", "functional", "performance", "operational", "overall"] }, description: "Scorecard type" },
      { name: "historyId", in: "path", required: true, schema: { type: "string", format: "uuid" }, description: "UUID of the history entry to restore" },
    ],
    responses: {
      200: { description: "Config restored successfully", content: { "application/json": { schema: { type: "object" } } } },
      400: { description: "Invalid scorecard type", content: { "application/json": { schema: { type: "object" } } } },
      404: { description: "History entry not found", content: { "application/json": { schema: { type: "object" } } } },
      500: { description: "Internal server error", content: { "application/json": { schema: { type: "object" } } } },
    },
  }),
  async (c) => {
    try {
      const type = c.req.param("type");
      const historyId = c.req.param("historyId");

      if (!isValidScorecardType(type)) {
        return c.json(
          {
            status: "error",
            message: `Invalid scorecard type: ${type}. Valid types: ${VALID_SCORECARD_TYPES.join(", ")}`,
          },
          400
        );
      }

      const jwtUser = c.get("jwtUser");
      const userEmail = jwtUser?.email || "unknown";

      const client = ScorecardConfigClient.getInstance();
      const result = await client.restoreConfig(type, historyId, userEmail);

      console.log(
        `[ScorecardAPI] Config restored: type=${type}, from=${historyId}, by=${userEmail}`
      );

      return c.json({
        status: "success",
        message: `Config for ${type} restored from history entry ${historyId}`,
        restored_from: result.restored_from,
        config: result.config,
      });
    } catch (error: any) {
      console.error("[ScorecardAPI] Error restoring config:", error?.message?.substring(0, 200));

      if (error.message?.includes("not found")) {
        return c.json(
          { status: "error", message: error.message },
          404
        );
      }

      return c.json(
        { status: "error", message: error.message || "Failed to restore config" },
        500
      );
    }
  }
);

export default scorecardApi;
