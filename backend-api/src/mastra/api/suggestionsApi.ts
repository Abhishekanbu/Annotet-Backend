/**
 * Suggestions API - Suggested Questions Endpoint
 *
 * Generates randomized question suggestions to help users discover platform capabilities.
 * Supports personalization based on user history.
 */

import { Hono } from "hono";
import { validator as zValidator, resolver, describeRoute } from "hono-openapi";
import { z } from "zod/v4";
import { generateSuggestedQuestions } from "./helpers/questionGenerator";
import { pgSessionClient } from "../setup";
import { extractJWTUser } from "./middleware/jwtAuth";
import { applyJWTOverride } from "./middleware/jwtHelpers";
import { createRequestLogger } from "./middleware/requestLogger";
import { resolvePermissions } from "./middleware/permissionGate";

const suggestionsApi = new Hono();

// ============================================================================
// ZOD SCHEMAS (Auto-generates OpenAPI/Swagger documentation)
// ============================================================================

/**
 * Request query parameters schema
 */
export const SuggestionsRequestSchema = z.object({
  user_email: z.string()
    .email("Invalid email format")
    .describe("User email address for personalization"),

  count: z.coerce.number()
    .int("Count must be an integer")
    .min(1, "Count must be at least 1")
    .max(50, "Count cannot exceed 50")
    .default(10)
    .describe("Number of questions to generate (1-50, default: 10)"),

  user_role: z.string()
    .optional()
    .default("SSO_AnnotetPulse_Admin")
    .describe("User role for authorization. Defaults to SSO_AnnotetPulse_Admin (full access). Controls which question categories are shown.")
});

/**
 * Single generated question schema
 */
export const GeneratedQuestionSchema = z.object({
  id: z.string()
    .uuid()
    .describe("Unique identifier for the question (UUID format)"),

  text: z.string()
    .min(1)
    .describe("Full question text"),

  category: z.enum([
    "performance",
    "functional",
    "quality",
    "operational",
    "vulnerability",
    "sprintdata",
    "umbrella",
    "sentinelone"
  ]).describe("Question category based on metric type"),

  project: z.string()
    .optional()
    .describe("Project name if question is project-specific"),

  time_period: z.string()
    .optional()
    .describe("Human-readable time period (e.g., 'last week', 'last 30 days')")
});

/**
 * API response schema
 */
export const SuggestionsResponseSchema = z.object({
  user_email: z.string()
    .describe("User email from request"),

  count: z.number()
    .int()
    .describe("Number of questions returned"),

  personalized: z.boolean()
    .describe("True if questions are personalized based on user history, false if random"),

  questions: z.array(GeneratedQuestionSchema)
    .describe("Array of generated questions"),

  generated_at: z.string()
    .datetime()
    .describe("ISO 8601 timestamp of generation")
});

/**
 * Error response schema
 */
export const ErrorResponseSchema = z.object({
  error: z.string().describe("Error message")
});

// ============================================================================
// HELPERS
// ============================================================================

/**
 * Map MCP server names → question template categories.
 * MCP has 8+ server names but templates use 6 categories.
 * "snyk" and "vulnerability" MCP servers both map to "vulnerability" question category.
 * "security" and "infrastructure" MCP servers have no direct template category.
 */
function mapMcpServersToQuestionCategories(allowedMcpServers: string[]): string[] {
  const categories = new Set<string>();
  for (const server of allowedMcpServers) {
    switch (server) {
      case "performance": categories.add("performance"); break;
      case "functional": categories.add("functional"); break;
      case "quality": categories.add("quality"); break;
      case "operational": categories.add("operational"); break;
      case "snyk":
      case "vulnerability": categories.add("vulnerability"); break;
      case "sprintdata": categories.add("sprintdata"); break;
      // D5 FIX: Add umbrella/sentinelone so users with these servers get suggested questions
      case "umbrella": categories.add("umbrella"); break;
      case "sentinelone": categories.add("sentinelone"); break;
      // "security" and "infrastructure" are aliases (resolved in permissionGate), not real MCP servers
    }
  }
  return Array.from(categories);
}

// ============================================================================
// API ENDPOINT
// ============================================================================

suggestionsApi.get(
  "/questions",
  describeRoute({
    tags: ["Suggestions"],
    summary: "Get suggested questions for user",
    description: `
**Generates randomized question suggestions to help users discover platform capabilities.**

## Features
- JWT authentication support (optional, controlled by JWT_ENABLED env var)
- Personalization based on user history (favorite projects)
- Randomized verb/metric/time period combinations
- 6 metric categories with weighted distribution
- 37 available projects from projectMapping.json
- Fast generation (<200ms response time)

## Authentication
- **JWT_ENABLED=false** (default): Uses query parameter \`user_email\`
- **JWT_ENABLED=true**: JWT \`sub\` claim overrides query value
- **Authorization Header**: \`Bearer <jwt-token>\` (when JWT enabled)

## Personalization Logic
- **Existing Users** (with session history):
  - 60% questions from user's top 3 favorite projects (based on message history)
  - 40% random questions from all 37 projects (for discovery)
  - Favorite projects determined by most frequently queried projects in last 30 days
- **New Users** (no session history):
  - 100% random questions from all 37 available projects
  - No project bias, maximum discovery

## Question Categories (Weighted Distribution)
- **performance** (30%): P95/P99 latency, APM metrics, response times, throughput
- **functional** (20%): Bugs, defects, Jira tickets, quality posture
- **quality** (20%): Code quality, SonarQube ratings, technical debt, coverage
- **operational** (10%): Uptime, incidents, alerts, availability
- **vulnerability** (10%): Security issues, CVEs, Snyk vulnerabilities, patches
- **sprintdata** (10%): Sprint velocity, story points, burndown, completion rate

## Randomization Components
- **Verbs**: "Show me", "Display", "What is", "What are", "Describe", "Get", "List", "How many"
- **Time Periods**: "last week", "last 2 weeks", "last month", "last 30 days", "last quarter"
- **Projects**: All 37 projects from projectMapping.json (CMDM, SFDC, CPTK, etc.)
- **Metrics**: P95, P99, average, critical bugs, high vulnerabilities, code quality, etc.

## Query Parameters
- \`user_email\`: User email for personalization (overridden by JWT when JWT_ENABLED=true)
- \`count\`: Number of questions to generate (1-50, default: 10)
- \`user_role\`: User role for permission filtering (default: SSO_AnnotetPulse_Admin). When JWT_ENABLED=true, JWT groups override this value.

## Response Format
- \`user_email\`: User email from request
- \`count\`: Number of questions returned
- \`personalized\`: True if based on user history, false if random
- \`questions\`: Array of generated questions with:
  - \`id\`: UUID for tracking
  - \`text\`: Full question text
  - \`category\`: Metric category (performance, functional, quality, etc.)
  - \`project\`: Project name (if project-specific)
  - \`time_period\`: Time period (if time-specific)
- \`generated_at\`: ISO 8601 timestamp

## Performance
- **Request time**: <200ms (in-memory generation)
- **Database query**: Single query for user history check
- **No external API calls**: All data from projectMapping.json

## Example
\`\`\`bash
GET /v1/suggestions/questions?user_email=john@example.com&count=10
Authorization: Bearer <jwt-token>  # Optional when JWT_ENABLED=true
\`\`\`

**Response**:
\`\`\`json
{
  "user_email": "john@example.com",
  "count": 10,
  "personalized": true,
  "questions": [
    {
      "id": "550e8400-e29b-41d4-a716-446655440000",
      "text": "Show me P95 latency for CMDM in the last 7 days",
      "category": "performance",
      "project": "schl cmdm",
      "time_period": "last 7 days"
    },
    {
      "id": "6ba7b810-9dad-11d1-80b4-00c04fd430c8",
      "text": "What are the critical vulnerabilities for Windows servers?",
      "category": "vulnerability"
    }
  ],
  "generated_at": "2025-01-13T10:30:00Z"
}
\`\`\`
    `.trim(),
    responses: {
      200: {
        description: "Successfully generated questions",
        content: {
          "application/json": {
            schema: { type: "object" },
            example: {
              user_email: "john.doe@demo.com",
              count: 10,
              personalized: true,
              questions: [
                {
                  id: "550e8400-e29b-41d4-a716-446655440000",
                  text: "Show me P95 latency for CMDM in the last 7 days",
                  category: "performance",
                  project: "schl cmdm",
                  time_period: "last 7 days"
                },
                {
                  id: "6ba7b810-9dad-11d1-80b4-00c04fd430c8",
                  text: "What are the critical vulnerabilities for Windows servers?",
                  category: "vulnerability"
                },
                {
                  id: "7c9e6679-7425-40de-944b-e07fc1f90ae7",
                  text: "Describe code quality for SFDC",
                  category: "quality",
                  project: "sfdc"
                }
              ],
              generated_at: "2025-01-06T10:30:00Z"
            }
          }
        }
      },
      400: {
        description: "Invalid request parameters (e.g., invalid email, count out of range)",
        content: {
          "application/json": {
            schema: { type: "object" },
            example: {
              error: "Invalid email format"
            }
          }
        }
      },
      500: {
        description: "Internal server error during question generation",
        content: {
          "application/json": {
            schema: { type: "object" },
            example: {
              error: "Failed to generate questions"
            }
          }
        }
      }
    }
  }),
  createRequestLogger(),
  extractJWTUser(),
  zValidator("query", SuggestionsRequestSchema),
  async (ctx) => {
    try {
      const queryData = ctx.req.valid("query");

      // ✅ REFACTORED: Use shared JWT override helper (ISSUE-001)
      const jwtResult = applyJWTOverride(ctx, queryData, "/v1/questions");
      if (!jwtResult) {
        return ctx.json(
          {
            error: "user_email is required (provide in query parameter or JWT)"
          },
          400
        );
      }

      const { user_email } = jwtResult;
      const count = queryData.count;
      const user_role = queryData.user_role;  // Default: "SSO_AnnotetPulse_Admin" from schema

      // Resolve permissions: JWT groups take priority, then user_role query param
      const jwtUser = ctx.get("jwtUser");
      const permissions = await resolvePermissions(
        jwtUser?.groups,    // From JWT (when JWT_ENABLED=true and token present)
        jwtUser?.email,     // From JWT
        user_role           // Fallback: query param, default "SSO_AnnotetPulse_Admin"
      );
      const allowedCategories = mapMcpServersToQuestionCategories(permissions.allowedMcpServers);

      console.log(`[SuggestionsAPI] Generating ${count} questions for user: ${user_email} (role: ${permissions.resolvedRole}, categories: [${allowedCategories.join(", ")}])`);

      // Generate questions filtered by allowed categories
      const questions = await generateSuggestedQuestions(count, user_email, allowedCategories);

      // Check if personalized (requires checking user history)
      // Use a quick query to check if user has any sessions
      const query = `
        SELECT COUNT(*) as count
        FROM annotetreporting.user_sessions
        WHERE user_email = $1
        LIMIT 1;
      `;

      const pool = await pgSessionClient.getPGPool();
      const client = await pool.connect();
      let personalized = false;

      try {
        const result = await client.query(query, [user_email]);
        personalized = parseInt(result.rows[0]?.count || '0') > 0;
      } catch (dbError) {
        console.error("[SuggestionsAPI] Error checking user history:", dbError);
        // Continue with personalized = false
      } finally {
        client.release();
      }

      console.log(`[SuggestionsAPI] Generated ${questions.length} questions (personalized: ${personalized})`);

      return ctx.json({
        user_email,
        count: questions.length,
        personalized,
        questions,
        generated_at: new Date().toISOString()
      });
    } catch (error) {
      console.error("[SuggestionsAPI] Error generating questions:", error);
      return ctx.json(
        { error: error instanceof Error ? error.message : "Failed to generate questions" },
        500
      );
    }
  }
);

export default suggestionsApi;
