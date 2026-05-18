import type { Context, Next } from "hono";
import { decodeJwt } from "jose";
import { createHash } from "crypto";
import { z } from "zod/v4";

// Extend Hono's ContextVariableMap for type safety
declare module 'hono' {
  interface ContextVariableMap {
    jwtUser?: JWTUserContext;
  }
}

export interface JWTUserContext {
  email: string;       // From JWT "sub" claim
  sessionId: string;   // From JWT "jti" claim
  rawToken: string;    // Original JWT (for logging/audit)
  groups?: string[];   // From JWT "groups" claim (Okta groups for OPA authorization)
}

/**
 * JWT Claims Schema for type validation (VULN-005 fix)
 * Validates that JWT claims are of expected types to prevent injection attacks
 */
const JWTClaimsSchema = z.object({
  sub: z.string().min(1).max(255),    // Okta user ID or email (Okta uses user IDs like "00ux7oh23ba...")
  jti: z.string().min(1).max(255).optional(),  // Session ID (optional — Okta access tokens may not include jti)
  exp: z.number().int().positive().optional(),  // Expiration timestamp (optional for backward compat with old tokens)
  nbf: z.number().int().positive().optional(),  // Not-before timestamp (optional)
  iat: z.number().int().positive().optional(),  // Issued-at timestamp (optional)
  groups: z.array(z.string().max(100)).max(50).optional(),  // Okta groups for OPA authorization
  email: z.string().email().max(255).optional(),  // Okta email claim (used when sub is not an email)
  preferred_username: z.string().max(255).optional(),  // Okta preferred_username (fallback for email)
}).passthrough();  // Allow additional Okta claims (ver, cid, uid, scp, etc.) without failing validation

/**
 * Hash PII (email) for GDPR-compliant logging (VULN-003 fix)
 * Only used when JWT_ENABLED=true
 *
 * @param value - The PII value to hash
 * @returns First 8 characters of SHA-256 hash
 */
function hashPII(value: string): string {
  return createHash('sha256').update(value).digest('hex').substring(0, 8);
}

/**
 * Clock skew tolerance for JWT expiration validation (60 seconds)
 * Accounts for minor time differences between servers
 */
const CLOCK_SKEW_SECONDS = 60;

/**
 * Middleware to extract user email and session ID from JWT bearer token.
 *
 * - If Authorization header with Bearer token is present:
 *   - Decodes JWT (no verification - trusts Kong upstream auth)
 *   - Extracts "sub" claim → email
 *   - Extracts "jti" claim → sessionId
 *   - Stores in context for handler consumption
 *
 * - If Authorization header is missing or JWT invalid:
 *   - Continues without setting jwtUser in context
 *   - Handlers fall back to request body values (backward compatible)
 *
 * @returns Hono middleware function
 */
export function extractJWTUser() {
  return async (ctx: Context, next: Next) => {
    // ✅ FIX BUG-002: Case-insensitive env var check
    // Accept: JWT_ENABLED=true, TRUE, True, 1
    const jwtEnabledRaw = process.env.JWT_ENABLED?.toLowerCase().trim();
    const jwtEnabled = jwtEnabledRaw === "true" || jwtEnabledRaw === "1";

    // Log warning for invalid values (helps debugging)
    if (!jwtEnabled && jwtEnabledRaw && jwtEnabledRaw !== "false" && jwtEnabledRaw !== "0") {
      console.warn(`[JWT] Invalid JWT_ENABLED value: "${process.env.JWT_ENABLED}". Expected: true, false, 1, or 0. Defaulting to disabled.`);
    }

    if (!jwtEnabled) {
      // JWT disabled → pass through (backward compatible)
      return await next();
    }

    const authHeader = ctx.req.header("Authorization");

    // No bearer token → pass through (backward compatible)
    if (!authHeader?.startsWith("Bearer ")) {
      return await next();
    }

    // ✅ FIX ISSUE-002: Substring bounds check to prevent edge case crashes
    if (authHeader.length <= 7) {
      console.warn("[JWT] Authorization header has 'Bearer ' prefix but no token. Falling back to request body values.");
      return await next();
    }

    const token = authHeader.substring(7).trim();

    // Additional check for empty token after trimming
    if (token.length === 0) {
      console.warn("[JWT] Empty token after 'Bearer ' prefix. Falling back to request body values.");
      return await next();
    }

    try {
      // Decode JWT and validate
      const decoded = decodeJwt(token);

      // ✅ FIX VULN-002: JWT Expiration Validation
      // Check exp (expiration) and nbf (not-before) claims with clock skew tolerance
      const currentTimestamp = Math.floor(Date.now() / 1000);

      if (decoded.exp !== undefined) {
        if (decoded.exp + CLOCK_SKEW_SECONDS < currentTimestamp) {
          const expiredAt = new Date(decoded.exp * 1000).toISOString();
          console.warn(
            `[JWT] Token expired at ${expiredAt}. ` +
            `Falling back to request body values.`
          );
          return await next();
        }
      }

      if (decoded.nbf !== undefined) {
        if (decoded.nbf - CLOCK_SKEW_SECONDS > currentTimestamp) {
          const validFrom = new Date(decoded.nbf * 1000).toISOString();
          console.warn(
            `[JWT] Token not yet valid (valid from ${validFrom}). ` +
            `Falling back to request body values.`
          );
          return await next();
        }
      }

      // ✅ FIX VULN-005: JWT Claim Type Validation using Zod
      // Prevents injection attacks (e.g., object/array injection, XSS via email field)
      const validationResult = JWTClaimsSchema.safeParse(decoded);

      if (!validationResult.success) {
        const errors = validationResult.error.issues.map((e: z.ZodIssue) => `${e.path.join('.')}: ${e.message}`).join(', ');
        console.warn(
          `[JWT] Invalid claim types in token: ${errors}. ` +
          `Falling back to request body values.`
        );
        return await next();
      }

      // Extract validated claims (guaranteed to be correct types)
      // Okta sub can be a user ID (e.g., "00ux7oh...") or email — use email/preferred_username as fallback
      const { sub, jti, groups, email: emailClaim, preferred_username } = validationResult.data;
      const email = emailClaim || preferred_username || sub;
      const sessionId = jti || `okta-${sub.substring(0, 16)}`;

      // Store in context for handler consumption
      ctx.set("jwtUser", {
        email,
        sessionId,
        rawToken: token,
        groups,  // Okta groups array (used by OPA middleware)
      });

      // ✅ FIX VULN-003: PII Sanitization for GDPR Compliance
      // Hash email (8 chars) and truncate session ID (8 chars) in logs
      console.log(
        `[JWT] Extracted user from token: emailHash="${hashPII(email)}", ` +
        `sessionHash="${sessionId.substring(0, 8)}"`
      );
    } catch (error) {
      // JWT decode failed → log warning and continue without jwtUser
      console.warn(
        `[JWT] Failed to decode token: ${error instanceof Error ? error.message : "Unknown error"}. ` +
        `Falling back to request body values.`
      );
    }

    return await next();
  };
}
