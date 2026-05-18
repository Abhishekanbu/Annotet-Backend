/**
 * Intent Extraction Test API
 *
 * Standalone endpoint for testing intent extraction in Swagger.
 * Accepts a natural language query and returns the raw LLM extraction result
 * along with optional fuzzy-matched project names.
 */

import { Hono } from "hono";
import { describeRoute } from "hono-openapi";
import { extractIntentWithLLM, applyFuzzyMatching } from "./helpers/intentExtraction";
import { createRequestLogger } from "../middleware/requestLogger";

const intentExtractionApi = new Hono();

// =============================================================================
// POST /test - Test intent extraction for a query
// =============================================================================
intentExtractionApi.post(
  "/test",
  describeRoute({
    tags: ["Intent Extraction"],
    summary: "Test intent extraction for a query",
    description: `
## Intent Extraction Test Endpoint

Runs the LLM-powered intent extraction pipeline on a natural language query and returns the raw extraction result. Useful for debugging and validating how queries are interpreted before they hit the cards or chat endpoints.

### What it returns
- **rawExtraction**: Direct output from Gemini 2.5 Flash (project names, metric category, time period, filters)
- **fuzzyMatchedProjects**: Project names after fuzzy matching against the canonical project list (94% threshold)
- **timingMs**: How long the extraction took

### Optional: Conversation context
Pass \`previousQuestions\` to test multi-turn context resolution (e.g., "What about SFDC?" after asking about vulnerability data).
`,
    requestBody: {
      required: true,
      content: {
        "application/json": {
          schema: {
            type: "object",
            required: ["query"],
            properties: {
              query: {
                type: "string",
                description: "Natural language query to extract intent from",
                example: "critical os vulnerabilities hosted on aws older than 90 days",
              },
              previousQuestions: {
                type: "array",
                items: { type: "string" },
                description: "Optional previous questions for multi-turn context resolution",
                example: ["show me vulnerability data for SFDC"],
              },
            },
          },
        },
      },
    },
    responses: {
      200: {
        description: "Intent extraction result",
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                query: { type: "string", description: "The input query" },
                rawExtraction: {
                  type: "object",
                  properties: {
                    projectNames: { type: "array", items: { type: "string" } },
                    metricCategory: { type: "string" },
                    timePeriodDays: { oneOf: [{ type: "number" }, { type: "string", enum: ["NA"] }] },
                    platformName: { type: "string" },
                    vulnerabilityType: { type: "string" },
                    hostedAt: { type: "string" },
                    severity: { type: "string" },
                    aging: { type: "string" },
                  },
                },
                fuzzyMatchedProjects: { type: "array", items: { type: "string" } },
                timingMs: { type: "number" },
              },
            },
          },
        },
      },
      400: {
        description: "Missing query parameter",
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                error: { type: "string" },
              },
            },
          },
        },
      },
      500: {
        description: "Intent extraction failed",
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                error: { type: "string" },
                details: { type: "string" },
              },
            },
          },
        },
      },
    },
  }),
  createRequestLogger(),
  async (ctx) => {
    const body = await ctx.req.json().catch(() => ({}));
    const { query, previousQuestions } = body as {
      query?: string;
      previousQuestions?: string[];
    };

    if (!query || typeof query !== "string" || query.trim().length === 0) {
      return ctx.json({ error: "Missing or empty 'query' field in request body" }, 400);
    }

    const startTime = Date.now();

    try {
      // Run LLM intent extraction
      const rawExtraction = await extractIntentWithLLM(
        query.trim(),
        previousQuestions
      );

      // Run fuzzy matching on extracted project names
      const fuzzyMatchedProjects = rawExtraction.projectNames.length > 0
        ? await applyFuzzyMatching(rawExtraction.projectNames)
        : [];

      const timingMs = Date.now() - startTime;

      console.log(
        `[IntentExtractionTest] query="${query}" category=${rawExtraction.metricCategory} ` +
        `projects=[${rawExtraction.projectNames.join(", ")}] → fuzzy=[${fuzzyMatchedProjects.join(", ")}] ` +
        `time=${timingMs}ms`
      );

      return ctx.json({
        query: query.trim(),
        rawExtraction,
        fuzzyMatchedProjects,
        timingMs,
      });
    } catch (error) {
      const timingMs = Date.now() - startTime;
      console.error(`[IntentExtractionTest] FAILED query="${query}" time=${timingMs}ms`, error);
      return ctx.json(
        {
          error: "Intent extraction failed",
          details: error instanceof Error ? error.message : String(error),
        },
        500
      );
    }
  }
);

export default intentExtractionApi;
