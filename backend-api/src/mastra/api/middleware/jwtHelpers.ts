import type { Context } from "hono";

/**
 * Result of applying JWT override to request data
 */
export interface JWTOverrideResult {
  user_email: string;           // Validated email (from JWT or body)
  session_id: string;            // Validated session ID (from JWT, body, or generated)
  wasOverridden: boolean;        // True if JWT values were used
}

/**
 * Apply JWT override pattern: prioritize JWT-derived values over request body.
 *
 * This function:
 * 1. Extracts jwtUser from Hono context (set by extractJWTUser middleware)
 * 2. Uses JWT email/sessionId if present, falls back to body values
 * 3. Validates user_email is present (required field)
 * 4. Generates anonymous session_id if missing (optional field with fallback)
 * 5. Logs JWT override when applicable
 * 6. Overrides "session_test" with "temporary_session" for streaming endpoints (optional behavior)
 *
 * @param ctx - Hono context (contains jwtUser if JWT_ENABLED=true and valid token)
 * @param bodyData - Request body data containing user_email and session_id
 * @param endpointPath - Endpoint name for logging (e.g., "/v1/chat/stream")
 * @param overrideSessionTest - If true, replaces "session_test" with "temporary_session" (default: false)
 * @returns Validated user_email, session_id, and override status
 * @throws Returns null if user_email is missing/empty (caller should return 400 error)
 *
 * @example
 * // For streaming endpoints (override session_test → temporary_session)
 * const result = applyJWTOverride(ctx, bodyData, "/v1/chat/stream", true);
 *
 * // For non-streaming endpoints (keep session_test)
 * const result = applyJWTOverride(ctx, bodyData, "/v1/chat", false);
 *
 * if (!result) {
 *   return ctx.json({ error: "user_email is required" }, 400);
 * }
 * const { user_email, session_id } = result;
 */
export function applyJWTOverride(
  ctx: Context,
  bodyData: { user_email?: string; session_id?: string },
  endpointPath: string,
  overrideSessionTest: boolean = false
): JWTOverrideResult | null {
  // Extract JWT user from context (set by extractJWTUser middleware)
  const jwtUser = ctx.get("jwtUser");

  // Apply override: JWT values take precedence over body values
  const user_email = jwtUser?.email || bodyData.user_email;
  const session_id = jwtUser?.sessionId || bodyData.session_id;

  // Log JWT override when applicable
  if (jwtUser) {
    console.log(
      `[JWT Override] ${endpointPath}: email=${user_email} ` +
      `(body had: email=${bodyData.user_email})`
    );
  }

  // ✅ VALIDATE: user_email is REQUIRED (from JWT or body)
  if (!user_email || user_email.trim() === "") {
    console.error(`[${endpointPath}] Missing required field: user_email`);
    return null; // Caller should return 400 error
  }

  // ✅ VALIDATE: session_id is OPTIONAL (generate fallback if missing)
  let validated_session_id = session_id;
  if (!validated_session_id || validated_session_id.trim() === "") {
    validated_session_id = `anon-${Date.now()}`;
    console.warn(
      `[${endpointPath}] Missing session_id, using default: ${validated_session_id}`
    );
  }

  // ✅ OVERRIDE: For streaming endpoints, replace "session_test" with "temporary_session"
  // Reason: Enable history handling in streaming endpoints while keeping non-streaming backward compatible
  if (overrideSessionTest && validated_session_id === "session_test") {
    validated_session_id = "temporary_session";
    console.log(
      `[${endpointPath}] Overriding session_test → temporary_session (streaming endpoint default)`
    );
  }

  return {
    user_email,
    session_id: validated_session_id,
    wasOverridden: !!jwtUser,
  };
}
