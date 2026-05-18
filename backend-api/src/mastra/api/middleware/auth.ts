import type { Context, Next } from "hono";

/**
 * Bearer token authentication middleware
 *
 * Provides optional authentication for MCP Client API endpoints.
 * Disabled by default for non-breaking deployment.
 *
 * Usage:
 *   app.use('/v1/intent', requireAuth())
 *   app.use('/cards', requireAuth())
 *
 * Environment Variables:
 *   AUTH_ENABLED=true           # Enable auth (default: false for non-breaking)
 *   VALID_API_TOKENS=token1,token2  # Comma-separated valid tokens
 *
 * Example Request:
 *   curl -X POST http://localhost:4000/v1/intent \
 *     -H "Authorization: Bearer your-secret-token" \
 *     -H "Content-Type: application/json" \
 *     -d '{"user_input": "test"}'
 *
 * Security Notes:
 *   - Tokens are simple Bearer tokens (not JWT)
 *   - For production, consider using JWT with expiration
 *   - Tokens should be rotated regularly
 *   - Use HTTPS in production to prevent token interception
 */
export function requireAuth() {
  return async (ctx: Context, next: Next) => {
    // Check if auth is enabled (default: false for non-breaking)
    const authEnabled = process.env.AUTH_ENABLED === 'true';

    if (!authEnabled) {
      console.log('[Auth] Skipped (AUTH_ENABLED=false)');
      return next();
    }

    // Extract Authorization header
    const authHeader = ctx.req.header("Authorization");

    if (!authHeader) {
      console.warn('[Auth] Missing Authorization header');
      return ctx.json(
        {
          error: "Unauthorized",
          message: "Missing Authorization header. Expected: Bearer <token>",
          hint: "Include header: Authorization: Bearer <your-token>"
        },
        401
      );
    }

    if (!authHeader.startsWith("Bearer ")) {
      console.warn('[Auth] Invalid Authorization header format');
      return ctx.json(
        {
          error: "Unauthorized",
          message: "Invalid Authorization format. Expected: Bearer <token>",
          hint: "Format: Authorization: Bearer <your-token>"
        },
        401
      );
    }

    // Extract token
    const token = authHeader.substring(7).trim();

    if (!token) {
      console.warn('[Auth] Empty token');
      return ctx.json(
        {
          error: "Unauthorized",
          message: "Empty token provided"
        },
        401
      );
    }

    // Validate token against environment variable list
    const validTokens = (process.env.VALID_API_TOKENS || "")
      .split(",")
      .map(t => t.trim())
      .filter(t => t.length > 0);

    if (validTokens.length === 0) {
      console.error('[Auth] No valid tokens configured in VALID_API_TOKENS');
      return ctx.json(
        {
          error: "Server misconfigured",
          message: "No valid tokens configured. Contact administrator."
        },
        500
      );
    }

    if (!validTokens.includes(token)) {
      console.warn('[Auth] Invalid token provided');
      return ctx.json(
        {
          error: "Unauthorized",
          message: "Invalid token"
        },
        401
      );
    }

    // Token valid - proceed
    console.log('[Auth] Token validated successfully');
    await next();
  };
}

/**
 * Optional: Attach user context from token
 * For simple tokens, just stores token in context for logging/audit
 * For JWT tokens, could decode and extract user info
 *
 * Usage:
 *   app.use(requireAuth());
 *   app.use(attachUserContext());
 *
 * Access in handlers:
 *   const token = ctx.get("apiToken");
 */
export function attachUserContext() {
  return async (ctx: Context, next: Next) => {
    const authHeader = ctx.req.header("Authorization");

    if (authHeader?.startsWith("Bearer ")) {
      const token = authHeader.substring(7).trim();
      ctx.set("apiToken", token);

      // Optional: Log for audit trail
      console.log('[Auth] User context attached (token present)');
    }

    await next();
  };
}

/**
 * Utility: Verify token format (for testing/debugging)
 * Returns true if token matches expected format
 */
export function isValidTokenFormat(token: string): boolean {
  // Simple token: alphanumeric + hyphens, 16-64 chars
  return /^[a-zA-Z0-9\-_]{16,64}$/.test(token);
}
