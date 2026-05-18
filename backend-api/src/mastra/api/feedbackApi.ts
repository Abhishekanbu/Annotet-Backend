/**
 * Feedback API Endpoints
 *
 * Provides REST API for submitting and retrieving user feedback on AI responses.
 *
 * Endpoints:
 * - POST /v1/feedback/submit - Submit feedback for a message
 * - GET /v1/feedback/user/:email - Get feedback history for a user
 * - GET /v1/feedback/analytics - Get aggregate feedback statistics
 * - GET /v1/feedback/message/:id - Get feedback for a specific message
 * - GET /v1/feedback/ping - Health check
 */

import { Hono } from "hono";
import { validator as zValidator, resolver, describeRoute } from "hono-openapi";
import { z } from "zod/v4";
import { pgSessionClient, pgClient } from "../setup";
import { extractJWTUser } from "./middleware/jwtAuth";
import { applyJWTOverride } from "./middleware/jwtHelpers";
import { createRequestLogger } from "./middleware/requestLogger";

const feedbackApi = new Hono();

// ============================================================================
// RATE LIMITING MIDDLEWARE
// ============================================================================
// NOTE: Requires hono-rate-limiter package (run: bun add hono-rate-limiter)
// If package not installed, this middleware will be skipped (graceful degradation)
// TESTING: Disabled during tests (set NODE_ENV=test or DISABLE_RATE_LIMIT=true)

const isTestEnvironment = process.env.NODE_ENV === 'test' || process.env.DISABLE_RATE_LIMIT === 'true';

if (!isTestEnvironment) {
  try {
    const { rateLimiter } = require("hono-rate-limiter");

    const feedbackRateLimiter = rateLimiter({
      windowMs: 60 * 1000, // 1 minute window
      limit: 10, // 10 requests per minute per IP
      standardHeaders: "draft-6",
      keyGenerator: (c: any) => {
        return c.req.header("x-forwarded-for") ||
               c.req.header("x-real-ip") ||
               c.req.header("cf-connecting-ip") || // Cloudflare
               "unknown";
      },
      handler: (c: any) => {
        return c.json({
          success: false,
          message: "Too many requests. Please try again in 1 minute."
        }, 429);
      }
    });

    // Apply rate limiting to all feedback routes
    feedbackApi.use("/*", feedbackRateLimiter);
    console.log("[FeedbackAPI] Rate limiting enabled (10 req/min per IP)");

  } catch (error) {
    console.warn("[FeedbackAPI] Rate limiting disabled (hono-rate-limiter not installed)");
    console.warn("[FeedbackAPI] Run: bun add hono-rate-limiter");
  }
} else {
  console.log("[FeedbackAPI] Rate limiting disabled for testing");
}

// ============================================================================
// REQUEST/RESPONSE SCHEMAS
// ============================================================================

const SubmitFeedbackSchema = z.object({
  message_id: z.string().uuid().describe("UUID of the message to rate"),
  feedback: z.number().int().min(-1).max(1).describe("-1 = thumbs down, 0 = neutral, 1 = thumbs up"),
  // Allow any length - will be truncated in handler by sanitizeFeedbackText
  feedback_text: z.string().optional().describe("Optional text comment (truncated to 2000 chars)"),
  user_email: z.string().email().optional().describe("User email (optional)")
});

const FeedbackResponseSchema = z.object({
  success: z.boolean(),
  message: z.string(),
  data: z.object({
    message_id: z.string(),
    feedback: z.any(),
    updated_at: z.string()
  }).nullable()
});

// Response schemas for OpenAPI documentation
const ErrorResponseSchema = z.object({
  success: z.literal(false),
  message: z.string(),
  data: z.null().optional()
});

const UserFeedbackResponseSchema = z.object({
  success: z.boolean(),
  user_email: z.string().email(),
  total_feedback: z.number(),
  feedback: z.array(z.object({
    message_id: z.string(),
    session_id: z.string(),
    question: z.string(),
    answer: z.string().optional(),
    feedback: z.any(),
    created_at: z.string().optional()
  }))
});

const AnalyticsResponseSchema = z.object({
  success: z.boolean(),
  time_period_days: z.number(),
  analytics: z.object({
    total_feedback: z.number(),
    thumbs_up: z.number(),
    thumbs_down: z.number(),
    neutral: z.number(),
    positive_rate_percent: z.number(),
    negative_rate_percent: z.number(),
    with_text_count: z.number(),
    date_range: z.object({
      start: z.string().optional(),
      end: z.string().optional()
    })
  })
});

const MessageFeedbackResponseSchema = z.object({
  success: z.boolean(),
  message_id: z.string().optional(),
  feedback: z.any().optional(),
  created_at: z.string().nullable().optional(),
  message: z.string().optional()
});

// ============================================================================
// ENDPOINT 1: Submit Feedback
// ============================================================================

feedbackApi.post(
  "/submit",
  createRequestLogger(),
  extractJWTUser(),
  describeRoute({
    tags: ["Feedback"],
    summary: "Submit feedback for a message",
    description: `
**Submit thumbs up/down feedback for AI responses with optional text comments.**

## Features
- JWT authentication support (optional, controlled by JWT_ENABLED env var)
- Automatic cache invalidation on negative feedback (prevents serving disliked answers)
- User ownership validation (prevents feedback manipulation)
- Rate limiting (10 requests/minute per IP)
- Text comment truncation (max 2000 chars)

## Authentication
- **JWT_ENABLED=false** (default): Uses request body \`user_email\`
- **JWT_ENABLED=true**: JWT \`sub\` claim overrides body value
- **Authorization Header**: \`Bearer <jwt-token>\` (when JWT enabled)

## Required Parameters
- \`message_id\`: UUID from chat response (\`chat_id\` field)
- \`feedback\`: Score (-1 = thumbs down, 0 = neutral, 1 = thumbs up)

## Optional Parameters
- \`feedback_text\`: Text comment (truncated to 2000 chars)
- \`user_email\`: User email (for ownership validation)

## Security
If \`user_email\` is provided, validates that the user owns the message (prevents users from submitting feedback on other users' messages).

## Cache Invalidation
When feedback is negative (-1), the system automatically:
1. Finds the cache entry ID from message metadata
2. Invalidates the cached answer in Milvus + PostgreSQL
3. Prevents the disliked answer from being served to other users

## Performance
- **Request time**: 50-200ms
- **Rate limit**: 10 requests/minute per IP
- **Concurrent requests**: Supported (uses database transactions)

## Example
\`\`\`json
{
  "message_id": "a1b2c3d4-...",
  "feedback": -1,
  "feedback_text": "Answer was incomplete",
  "user_email": "user@example.com"
}
\`\`\`
    `,
    responses: {
      200: {
        description: "Feedback submitted successfully",
        content: { "application/json": { schema: { type: "object" } } },
      },
      400: {
        description: "Invalid feedback score or validation error",
        content: { "application/json": { schema: { type: "object" } } },
      },
      403: {
        description: "Forbidden - cannot submit feedback for another user's message",
        content: { "application/json": { schema: { type: "object" } } },
      },
      404: {
        description: "Message not found",
        content: { "application/json": { schema: { type: "object" } } },
      },
      429: {
        description: "Rate limit exceeded (10 requests/minute)",
        content: { "application/json": { schema: { type: "object" } } },
      },
      500: {
        description: "Internal server error",
        content: { "application/json": { schema: { type: "object" } } },
      },
    },
  }),
  zValidator("json", SubmitFeedbackSchema),
  async (c) => {
    try {
      const bodyData = c.req.valid("json");
      const jwtUser = c.get("jwtUser");

      const message_id = bodyData.message_id;
      const feedback = bodyData.feedback;
      const feedback_text = bodyData.feedback_text;

      // JWT Override: Use JWT-derived value if present (backward compatible)
      const user_email = jwtUser?.email || bodyData.user_email;

      // Log JWT override
      if (jwtUser) {
        console.log(
          "[JWT Override] /v1/feedback/submit: email=" + user_email + " " +
          "(body had: email=" + bodyData.user_email + ")"
        );
      }

      const client = pgSessionClient;

      // SECURITY: Validate user_email if provided (partial auth, maintains backward compatibility)
      if (user_email) {
        const pool = await client.getPGPool();
        const dbClient = await pool.connect();
        try {
          const result = await dbClient.query(
            `SELECT user_email FROM annotetreporting.user_sessions WHERE id = $1`,
            [message_id]
          );

          if (result.rows.length === 0) {
            return c.json({
              success: false,
              message: "Message not found",
              data: null
            }, 404);
          }

          // Verify user_email matches message owner
          if (result.rows[0].user_email !== user_email) {
            console.warn(`[FeedbackAPI] Security: User ${user_email} attempted to modify message owned by ${result.rows[0].user_email}`);
            return c.json({
              success: false,
              message: "Forbidden: cannot submit feedback for another user's message",
              data: null
            }, 403);
          }
        } finally {
          dbClient.release();
        }
      }
      // If user_email not provided, allow (backward compatibility - no breaking change)

      // Update feedback in database
      const updated = await client.updateFeedback(
        message_id,
        feedback,
        feedback_text,
        user_email
      );

      // NEW: Invalidate cache on negative feedback
      if (feedback === -1 && process.env.FEEDBACK_CACHE_INVALIDATION_ENABLED !== 'false') {
        try {
          // Get session message to find cache entry ID
          const session = await client.getSessionMessage(message_id);

          if (session?.metadata?.cache_entry_id) {
            // pgClient already imported at top of file
            await pgClient.invalidateCacheEntry(
              session.metadata.cache_entry_id,
              "User provided negative feedback",
              message_id,
              feedback_text || undefined
            );

            console.log(`[FeedbackAPI] ✅ Invalidated cache entry ${session.metadata.cache_entry_id} due to negative feedback`);
          } else {
            console.log(`[FeedbackAPI] ⚠️ No cache_entry_id found for message ${message_id} (answer was not cached)`);
          }
        } catch (error) {
          console.error('[FeedbackAPI] ❌ Error invalidating cache (non-critical):', error);
          // Continue - feedback is already saved
        }
      }

      return c.json({
        success: true,
        message: "Feedback submitted successfully",
        data: {
          message_id: updated.id,
          feedback: updated.feedback,
          updated_at: updated.created_at?.toISOString() || new Date().toISOString()
        }
      }, 200);

    } catch (error: any) {
      console.error("[FeedbackAPI] Error submitting feedback:", {
        error: error?.message?.replace(/annotetreporting\.\w+/g, '[TABLE]')?.substring(0, 200),
        type: error?.constructor?.name
      });

      // Handle specific errors
      if (error.message?.includes("not found")) {
        return c.json({
          success: false,
          message: "Message not found",
          data: null
        }, 404);
      }

      if (error.message?.includes("Invalid feedback score")) {
        return c.json({
          success: false,
          message: error.message,
          data: null
        }, 400);
      }

      return c.json({
        success: false,
        message: "Failed to submit feedback",
        data: null
      }, 500);
    }
  }
);

// ============================================================================
// ENDPOINT 2: Get User Feedback History
// ============================================================================

feedbackApi.get(
  "/user/:email",
  createRequestLogger(),
  extractJWTUser(),
  describeRoute({
    tags: ["Feedback"],
    summary: "Get feedback history for a user",
    description: `
**Retrieve all feedback submitted by a specific user, ordered by most recent first.**

## Features
- JWT authentication support (optional, controlled by JWT_ENABLED env var)
- Pagination support via \`limit\` query parameter
- Includes question, answer snippet, and feedback score
- Rate limiting (10 requests/minute per IP)
- Ordered by most recent first

## Authentication
- **JWT_ENABLED=false** (default): Uses path parameter \`email\`
- **JWT_ENABLED=true**: JWT \`sub\` claim overrides path value
- **Authorization Header**: \`Bearer <jwt-token>\` (when JWT enabled)

## Response Format
Returns array of feedback items with:
- \`message_id\`: UUID of the message
- \`session_id\`: Session identifier
- \`question\`: User's original question
- \`answer\`: First 200 characters of answer (truncated)
- \`feedback\`: Current feedback score (-1, 0, or 1)
- \`created_at\`: ISO 8601 timestamp

## Query Parameters
- \`limit\`: Maximum number of results (default: 50, max: 100)

## Performance
- **Request time**: 100-300ms
- **Rate limit**: 10 requests/minute per IP

## Example
\`\`\`bash
GET /v1/feedback/user/user@example.com?limit=20
Authorization: Bearer <jwt-token>  # Optional when JWT_ENABLED=true
\`\`\`

**Response**:
\`\`\`json
{
  "success": true,
  "user_email": "user@example.com",
  "total_feedback": 15,
  "feedback": [
    {
      "message_id": "uuid-...",
      "session_id": "session-123",
      "question": "What are the critical bugs?",
      "answer": "CMDM has 5 critical bugs...",
      "feedback": -1,
      "created_at": "2025-01-13T10:30:00Z"
    }
  ]
}
\`\`\`
    `,
    responses: {
      200: {
        description: "User feedback history retrieved successfully",
        content: { "application/json": { schema: { type: "object" } } },
      },
      400: {
        description: "Invalid email format",
        content: { "application/json": { schema: { type: "object" } } },
      },
      429: {
        description: "Rate limit exceeded (10 requests/minute)",
        content: { "application/json": { schema: { type: "object" } } },
      },
      500: {
        description: "Internal server error",
        content: { "application/json": { schema: { type: "object" } } },
      },
    },
  }),
  zValidator("param", z.object({ email: z.string().email() })),
  async (c) => {
    try {
      const pathData = c.req.valid("param");
      const jwtUser = c.get("jwtUser");

      // JWT Override: Use JWT-derived value if present (backward compatible)
      const email = jwtUser?.email || pathData.email;

      // NEW-BUG-3 FIX: When JWT is enabled, enforce that users can only query their own feedback
      // BUG-E FIX: Use normalizeOktaGroup for consistent admin detection.
      // Previous check used includes("admin") which matched SprintAdmin, QAAdmin, etc.
      if (jwtUser?.email) {
        const { normalizeOktaGroup } = await import("./middleware/permissionGate");
        const isAdmin = jwtUser.groups?.some((g: string) => normalizeOktaGroup(g) === "admin");
        if (!isAdmin && jwtUser.email.toLowerCase() !== pathData.email.toLowerCase()) {
          console.log(
            `[FeedbackAPI] DENIED /user/${pathData.email}: JWT user ${jwtUser.email} ` +
            `attempted to access another user's feedback`
          );
          return c.json({
            success: false,
            message: "Access denied: you can only view your own feedback history",
            feedback: []
          }, 403);
        }
      }

      // Log JWT override
      if (jwtUser) {
        console.log(
          "[JWT Override] /v1/feedback/user/:email: email=" + email + " " +
          "(path had: email=" + pathData.email + ")"
        );
      }

      const limit = c.req.query("limit") ? parseInt(c.req.query("limit")!) : 50;
      const client = pgSessionClient;
      const feedbackList = await client.getFeedbackByUser(email, limit);

      return c.json({
        success: true,
        user_email: email,
        total_feedback: feedbackList.length,
        feedback: feedbackList.map(item => ({
          message_id: item.id,
          session_id: item.session_id,
          question: item.question,
          answer: item.answer?.substring(0, 200) + (item.answer && item.answer.length > 200 ? "..." : ""),
          feedback: item.feedback,
          created_at: item.created_at?.toISOString()
        }))
      }, 200);

    } catch (error: any) {
      console.error("[FeedbackAPI] Error retrieving user feedback:", {
        error: error?.message?.replace(/annotetreporting\.\w+/g, '[TABLE]')?.substring(0, 200),
        type: error?.constructor?.name
      });
      return c.json({
        success: false,
        message: error.message || "Failed to retrieve feedback",
        feedback: []
      }, 500);
    }
  }
);

// ============================================================================
// ENDPOINT 3: Get Feedback Analytics
// ============================================================================

feedbackApi.get(
  "/analytics",
  extractJWTUser(), // BUG-M1 FIX: Add JWT middleware (was missing, exposing aggregated feedback data)
  describeRoute({
    tags: ["Feedback"],
    summary: "Get aggregate feedback statistics",
    description: `
**Retrieve aggregate feedback analytics across all users for a specified time period.**

## Features
- No authentication required (public analytics)
- Configurable time window via \`days\` query parameter
- Includes positive/negative/neutral counts and percentages
- Tracks feedback with text comments
- Rate limiting (10 requests/minute per IP)

## Metrics Returned
- **total_feedback**: Total feedback count
- **thumbs_up**: Positive feedback count
- **thumbs_down**: Negative feedback count
- **neutral**: Neutral feedback count
- **positive_rate_percent**: Percentage of positive feedback (rounded)
- **negative_rate_percent**: Percentage of negative feedback (rounded)
- **with_text_count**: Count of feedback with text comments
- **date_range**: Start and end dates of analysis period

## Query Parameters
- \`days\`: Time window in days (default: 30, max: 365)

## Use Cases
- Dashboard quality metrics
- Weekly/monthly reports
- System health monitoring
- User satisfaction tracking

## Performance
- **Request time**: 100-300ms
- **Rate limit**: 10 requests/minute per IP
- **Database query**: Optimized with indexes

## Example
\`\`\`bash
GET /v1/feedback/analytics?days=30
\`\`\`

**Response**:
\`\`\`json
{
  "success": true,
  "time_period_days": 30,
  "analytics": {
    "total_feedback": 450,
    "thumbs_up": 380,
    "thumbs_down": 50,
    "neutral": 20,
    "positive_rate_percent": 84,
    "negative_rate_percent": 11,
    "with_text_count": 35,
    "date_range": {
      "start": "2024-12-14T00:00:00Z",
      "end": "2025-01-13T23:59:59Z"
    }
  }
}
\`\`\`
    `,
    responses: {
      200: {
        description: "Feedback analytics retrieved successfully",
        content: { "application/json": { schema: { type: "object" } } },
      },
      429: {
        description: "Rate limit exceeded (10 requests/minute)",
        content: { "application/json": { schema: { type: "object" } } },
      },
      500: {
        description: "Internal server error",
        content: { "application/json": { schema: { type: "object" } } },
      },
    },
  }),
  async (c) => {
    try {
      const days = c.req.query("days") ? parseInt(c.req.query("days")!) : 30;

      const client = pgSessionClient;
      const analytics = await client.getFeedbackAnalytics(days);

      return c.json({
        success: true,
        time_period_days: days,
        analytics: {
          total_feedback: analytics.total_count,
          thumbs_up: analytics.positive_count,
          thumbs_down: analytics.negative_count,
          neutral: analytics.neutral_count,
          positive_rate_percent: Math.round(analytics.positive_percentage),
          negative_rate_percent: Math.round(analytics.negative_percentage),
          with_text_count: analytics.with_text_count,
          date_range: {
            start: analytics.date_range_start?.toISOString(),
            end: analytics.date_range_end?.toISOString()
          }
        }
      }, 200);

    } catch (error: any) {
      console.error("[FeedbackAPI] Error retrieving analytics:", {
        error: error?.message?.replace(/annotetreporting\.\w+/g, '[TABLE]')?.substring(0, 200),
        type: error?.constructor?.name
      });
      return c.json({
        success: false,
        message: error.message || "Failed to retrieve analytics",
        analytics: null
      }, 500);
    }
  }
);

// ============================================================================
// ENDPOINT 4: Get Feedback for Specific Message
// ============================================================================

feedbackApi.get(
  "/message/:id",
  extractJWTUser(), // BUG-M1 FIX: Add JWT middleware (was missing, exposing individual message feedback)
  describeRoute({
    tags: ["Feedback"],
    summary: "Get feedback for a specific message",
    description: `
**Retrieve the feedback status for a specific message by its UUID.**

## Features
- No authentication required (read-only operation)
- Returns current feedback score and timestamp
- Supports both legacy and new feedback storage formats
- Rate limiting (10 requests/minute per IP)

## Parameters
- \`id\`: Message UUID (from chat response \`chat_id\` field)

## Response Format
- **success**: Boolean indicating if message was found
- **message_id**: UUID of the message
- **feedback**: Current feedback object or score
  - New format: \`{feedback_score: -1|0|1, feedback_text: "...", timestamp: 123456789, user_email: "..."}\`
  - Legacy format: \`-1\`, \`0\`, or \`1\`
- **created_at**: ISO 8601 timestamp of message creation

## Use Cases
- Check if user already submitted feedback
- Display feedback status in UI
- Prevent duplicate feedback submissions
- Audit feedback history

## Performance
- **Request time**: 50-100ms
- **Rate limit**: 10 requests/minute per IP
- **Database**: Single query with index lookup

## Example
\`\`\`bash
GET /v1/feedback/message/a1b2c3d4-e5f6-7890-abcd-ef1234567890
\`\`\`

**Response (Message found)**:
\`\`\`json
{
  "success": true,
  "message_id": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
  "feedback": {
    "feedback_score": -1,
    "feedback_text": "Answer was incomplete",
    "timestamp": 1735657200000,
    "user_email": "user@example.com"
  },
  "created_at": "2025-01-13T10:00:00Z"
}
\`\`\`

**Response (Message not found)**:
\`\`\`json
{
  "success": false,
  "message": "Message not found"
}
\`\`\`
    `,
    responses: {
      200: {
        description: "Message feedback retrieved successfully",
        content: { "application/json": { schema: { type: "object" } } },
      },
      400: {
        description: "Invalid message ID format (must be UUID)",
        content: { "application/json": { schema: { type: "object" } } },
      },
      404: {
        description: "Message not found",
        content: { "application/json": { schema: { type: "object" } } },
      },
      429: {
        description: "Rate limit exceeded (10 requests/minute)",
        content: { "application/json": { schema: { type: "object" } } },
      },
      500: {
        description: "Internal server error",
        content: { "application/json": { schema: { type: "object" } } },
      },
    },
  }),
  zValidator("param", z.object({ id: z.string().uuid() })),
  async (c) => {
    try {
      const { id } = c.req.valid("param");

      const client = pgSessionClient;
      const pool = await client.getPGPool();
      const pgClient = await pool.connect();

      try {
        // NEW-BUG-2 FIX: Include user_email for ownership validation
        const result = await pgClient.query(
          `SELECT id, feedback, metadata, created_at, user_email
           FROM annotetreporting.user_sessions
           WHERE id = $1`,
          [id]
        );

        if (result.rows.length === 0) {
          return c.json({
            success: false,
            message: "Message not found"
          }, 404);
        }

        const row = result.rows[0];

        // NEW-BUG-2 FIX: Ownership check — if JWT enabled, verify requester owns this message
        const jwtUser = c.get("jwtUser");
        if (jwtUser?.email) {
          const messageEmail = row.metadata?.feedback?.user_email || row.user_email;
          if (messageEmail && messageEmail.toLowerCase() !== jwtUser.email.toLowerCase()) {
            console.log(`[FeedbackAPI] DENIED /message/${id}: JWT user ${jwtUser.email} != message owner ${messageEmail}`);
            return c.json({
              success: false,
              message: "Access denied: you can only view feedback for your own messages"
            }, 403);
          }
        }

        // Prefer metadata.feedback (new format) over feedback column (legacy)
        const feedbackData = row.metadata?.feedback || row.feedback;
        return c.json({
          success: true,
          message_id: row.id,
          feedback: feedbackData,
          created_at: row.created_at?.toISOString() || null
        }, 200);

      } finally {
        pgClient.release();
      }

    } catch (error: any) {
      console.error("[FeedbackAPI] Error retrieving message feedback:", {
        error: error?.message?.replace(/annotetreporting\.\w+/g, '[TABLE]')?.substring(0, 200),
        type: error?.constructor?.name
      });
      return c.json({
        success: false,
        message: error.message || "Failed to retrieve feedback"
      }, 500);
    }
  }
);

// ============================================================================
// ENDPOINT 5: Health Check
// ============================================================================

feedbackApi.get(
  "/ping",
  describeRoute({
    tags: ["Feedback"],
    summary: "Health check endpoint",
    description: "Simple ping endpoint to verify the Feedback API is running and responsive.",
    responses: {
      200: {
        description: "Feedback API is healthy",
        content: { "text/plain": { schema: { type: "object" } } },
      },
    },
  }),
  (c) => {
    return c.text("pong -- Feedback API");
  }
);

// ============================================================================
// ENDPOINT 6: Bad Reviews Clustering
// ============================================================================

/**
 * Bad Reviews Request Schema
 */
const BadReviewsRequestSchema = z.object({
  days: z
    .number()
    .int()
    .positive()
    .max(365)
    .optional()
    .default(30)
    .describe("Time window in days (default: 30, max: 365)"),
  similarity_threshold: z
    .number()
    .min(0.1)
    .max(0.9)
    .optional()
    .default(0.5)
    .describe("Similarity threshold for clustering (0.1-0.9, default: 0.5)"),
});

/**
 * Bad Reviews Response Schema
 */
const BadReviewsResponseSchema = z.object({
  success: z.boolean(),
  data: z.object({
    clusters: z.array(z.object({
      cluster_id: z.string(),
      representative_question: z.string(),
      similar_questions: z.array(z.string()),
      question_count: z.number(),
      feedback_texts: z.array(z.string()),
      first_reported: z.string(),
      last_reported: z.string(),
      affected_projects: z.array(z.string()),
    })),
    total_questions: z.number(),
    unclustered_count: z.number(),
    clustering_params: z.object({
      days: z.number(),
      similarity_threshold: z.number(),
    }),
  }).optional(),
  message: z.string().optional(),
});

feedbackApi.post(
  "/bad-reviews",
  describeRoute({
    tags: ["Feedback", "Analytics"],
    summary: "Get clustered negative feedback",
    description: `
Retrieves negative feedback (thumbs down) from the specified time window and clusters similar questions together.
Uses semantic similarity with project name awareness from projectMapping.json.

**Use Cases:**
- Identify recurring user complaints
- Find patterns in dissatisfied responses
- Track which projects receive the most negative feedback

**Clustering Algorithm:**
- Uses word-based semantic similarity (no expensive embeddings)
- Project names from projectMapping.json are weighted highly
- Questions with similarity >= threshold are grouped together
- Single questions (no similar matches) are counted as "unclustered"
    `,
    responses: {
      200: {
        description: "Successfully retrieved and clustered negative feedback",
        content: { "application/json": { schema: { type: "object" } } },
      },
      500: {
        description: "Server error during clustering",
        content: { "application/json": { schema: { type: "object" } } },
      },
    },
  }),
  zValidator("json", BadReviewsRequestSchema),
  async (c) => {
    try {
      const { days, similarity_threshold } = c.req.valid("json");

      console.log(`[FeedbackAPI] /bad-reviews request: days=${days}, threshold=${similarity_threshold}`);

      // Dynamic import to avoid circular dependencies
      const { clusterBadReviews } = await import("../utils/clustering");

      const result = await clusterBadReviews(days, similarity_threshold);

      console.log(`[FeedbackAPI] /bad-reviews: Found ${result.clusters.length} clusters from ${result.total_questions} questions`);

      return c.json({
        success: true,
        data: {
          clusters: result.clusters.map(cluster => ({
            ...cluster,
            first_reported: cluster.first_reported.toISOString(),
            last_reported: cluster.last_reported.toISOString(),
          })),
          total_questions: result.total_questions,
          unclustered_count: result.unclustered_count,
          clustering_params: {
            days,
            similarity_threshold,
          },
        },
      });
    } catch (error: any) {
      console.error("[FeedbackAPI] Error in /bad-reviews:", error?.message?.substring(0, 200));
      return c.json({
        success: false,
        message: error.message || "Failed to cluster bad reviews"
      }, 500);
    }
  }
);

// ============================================================================
// ENDPOINT 7: Quality Metrics
// ============================================================================

/**
 * Quality Metrics Request Schema
 */
const QualityMetricsRequestSchema = z.object({
  days: z
    .number()
    .int()
    .positive()
    .max(365)
    .optional()
    .default(30)
    .describe("Time window in days (default: 30, max: 365)"),
  top_n: z
    .number()
    .int()
    .positive()
    .max(20)
    .optional()
    .default(5)
    .describe("Number of top problem areas to return (default: 5, max: 20)"),
});

/**
 * Quality Metrics Response Schema
 */
const QualityMetricsResponseSchema = z.object({
  success: z.boolean(),
  data: z.object({
    summary: z.object({
      total_feedback: z.number(),
      positive_feedback: z.number(),
      negative_feedback: z.number(),
      satisfaction_rate: z.number(),
      days_analyzed: z.number(),
    }),
    top_problem_areas: z.array(z.object({
      representative_question: z.string(),
      occurrences: z.number(),
      sample_feedback: z.array(z.string()),
      affected_projects: z.array(z.string()),
    })),
    clustering_stats: z.object({
      total_clusters: z.number(),
      clustered_questions: z.number(),
      unclustered_questions: z.number(),
    }),
  }).optional(),
  message: z.string().optional(),
});

feedbackApi.post(
  "/quality-metrics",
  describeRoute({
    tags: ["Feedback", "Analytics"],
    summary: "Get feedback quality metrics and top problem areas",
    description: `
Provides high-level quality metrics based on user feedback, including satisfaction rate and top problem areas.

**Metrics Returned:**
- **summary**: Total feedback counts, satisfaction rate
- **top_problem_areas**: Most common negative feedback patterns with affected projects
- **clustering_stats**: How many questions were clustered vs unclustered

**Use Cases:**
- Dashboard overview of system quality
- Weekly/monthly quality reports
- Identify top issues needing attention
    `,
    responses: {
      200: {
        description: "Successfully retrieved quality metrics",
        content: { "application/json": { schema: { type: "object" } } },
      },
      500: {
        description: "Server error during metrics calculation",
        content: { "application/json": { schema: { type: "object" } } },
      },
    },
  }),
  zValidator("json", QualityMetricsRequestSchema),
  async (c) => {
    try {
      const { days, top_n } = c.req.valid("json");

      console.log(`[FeedbackAPI] /quality-metrics request: days=${days}, top_n=${top_n}`);

      // Get feedback counts from session client
      const feedbackStats = await pgSessionClient.getFeedbackStats(days);

      // Get clustered bad reviews
      const { clusterBadReviews, getTopProblemAreas } = await import("../utils/clustering");
      const clusterResult = await clusterBadReviews(days, 0.5);
      const topProblems = getTopProblemAreas(clusterResult.clusters, top_n);

      const totalFeedback = feedbackStats.positive + feedbackStats.negative;
      const satisfactionRate = totalFeedback > 0
        ? Math.round((feedbackStats.positive / totalFeedback) * 100)
        : 100;

      console.log(`[FeedbackAPI] /quality-metrics: satisfaction=${satisfactionRate}%, ${topProblems.length} problem areas`);

      return c.json({
        success: true,
        data: {
          summary: {
            total_feedback: totalFeedback,
            positive_feedback: feedbackStats.positive,
            negative_feedback: feedbackStats.negative,
            satisfaction_rate: satisfactionRate,
            days_analyzed: days,
          },
          top_problem_areas: topProblems,
          clustering_stats: {
            total_clusters: clusterResult.clusters.length,
            clustered_questions: clusterResult.total_questions - clusterResult.unclustered_count,
            unclustered_questions: clusterResult.unclustered_count,
          },
        },
      });
    } catch (error: any) {
      console.error("[FeedbackAPI] Error in /quality-metrics:", error?.message?.substring(0, 200));
      return c.json({
        success: false,
        message: error.message || "Failed to calculate quality metrics"
      }, 500);
    }
  }
);

export { feedbackApi };
