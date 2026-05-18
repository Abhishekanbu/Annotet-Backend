import type { Context, Next } from "hono";
import { v4 as uuidv4 } from "uuid";

/**
 * Request log data structure
 */
export interface RequestLogData {
  requestId: string;
  timestamp: string;
  method: string;
  path: string;
  headers: Record<string, string>;
  body?: any;
  queryParams: Record<string, string>;
  userEmail?: string;
  conversationId?: string;
  modelName?: string;
  curlCommand: string;
}

/**
 * Generate unique request ID
 */
function generateRequestId(): string {
  return `req-${uuidv4().slice(0, 8)}`;
}

/**
 * Mask sensitive data in strings (tokens, API keys, passwords)
 * Shows first 10 characters + "...***"
 */
function maskSensitiveValue(value: string): string {
  if (!value || value.length <= 10) {
    return "***";
  }
  return `${value.slice(0, 10)}...***`;
}

/**
 * Sanitize headers - mask authorization tokens
 */
function sanitizeHeaders(headers: Record<string, string | undefined>): Record<string, string> {
  const sanitized: Record<string, string> = {};

  for (const [key, value] of Object.entries(headers)) {
    if (!value) continue;

    const lowerKey = key.toLowerCase();
    if (lowerKey === "authorization" || lowerKey === "x-api-key" || lowerKey === "api-key") {
      sanitized[key] = maskSensitiveValue(value);
    } else {
      sanitized[key] = value;
    }
  }

  return sanitized;
}

/**
 * Recursively mask sensitive fields in objects
 */
function maskSensitiveData(obj: any): any {
  if (!obj || typeof obj !== "object") {
    return obj;
  }

  if (Array.isArray(obj)) {
    return obj.map((item) => maskSensitiveData(item));
  }

  const masked: any = {};
  for (const [key, value] of Object.entries(obj)) {
    const lowerKey = key.toLowerCase();

    // Mask these fields
    if (
      lowerKey.includes("password") ||
      lowerKey.includes("token") ||
      lowerKey.includes("secret") ||
      lowerKey.includes("api_key") ||
      lowerKey.includes("apikey")
    ) {
      masked[key] = typeof value === "string" ? maskSensitiveValue(value) : "***";
    } else if (typeof value === "object") {
      masked[key] = maskSensitiveData(value);
    } else {
      masked[key] = value;
    }
  }

  return masked;
}

/**
 * Generate curl-equivalent command for debugging
 */
function generateCurlCommand(
  method: string,
  url: string,
  headers: Record<string, string>,
  body?: any
): string {
  let curl = `curl -X ${method} '${url}'`;

  // Add headers
  for (const [key, value] of Object.entries(headers)) {
    curl += ` -H '${key}: ${value}'`;
  }

  // Add body for POST/PUT/PATCH
  if (body && ["POST", "PUT", "PATCH"].includes(method)) {
    const bodyStr = typeof body === "string" ? body : JSON.stringify(body);
    // Escape single quotes in body
    const escapedBody = bodyStr.replace(/'/g, "'\\''");
    curl += ` -d '${escapedBody}'`;
  }

  return curl;
}

/**
 * Capture request details for logging
 */
async function captureRequest(
  ctx: Context,
  requestId: string
): Promise<RequestLogData> {
  const req = ctx.req;

  // Extract headers
  const rawHeaders: Record<string, string | undefined> = {};
  ctx.req.raw.headers.forEach((value, key) => {
    rawHeaders[key] = value;
  });
  const sanitizedHeaders = sanitizeHeaders(rawHeaders);

  // Extract body (if present)
  let body: any = undefined;
  const contentType = req.header("content-type") || "";

  if (
    contentType.includes("application/json") &&
    ["POST", "PUT", "PATCH"].includes(req.method)
  ) {
    try {
      // Clone the request to avoid consuming the body
      const clonedReq = ctx.req.raw.clone();
      const rawBody = await clonedReq.text();
      if (rawBody) {
        body = JSON.parse(rawBody);
        body = maskSensitiveData(body);
      }
    } catch (err) {
      body = { _error: "Could not parse request body" };
    }
  }

  // Extract query params
  const queryParams: Record<string, string> = {};
  const url = new URL(req.url);
  url.searchParams.forEach((value, key) => {
    queryParams[key] = value;
  });

  // Build full URL
  const fullUrl = `${url.protocol}//${url.host}${url.pathname}${url.search}`;

  // Generate curl command
  const curlCommand = generateCurlCommand(
    req.method,
    fullUrl,
    sanitizedHeaders,
    body
  );

  return {
    requestId,
    timestamp: new Date().toISOString(),
    method: req.method,
    path: url.pathname,
    headers: sanitizedHeaders,
    body,
    queryParams,
    userEmail: body?.user_email,
    conversationId: body?.conversation_id,
    modelName: body?.model_name,
    curlCommand,
  };
}

/**
 * Request logger middleware for Hono
 *
 * Logs all incoming requests with:
 * - Request ID (for correlation)
 * - Method, path, headers (sanitized)
 * - Request body (sanitized)
 * - Query parameters
 * - Curl-equivalent command for debugging
 * - Response status and latency
 *
 * Security features:
 * - Always masks authorization tokens (first 10 chars + "...***")
 * - Always masks passwords, API keys, secrets
 * - Always logs request body (debugging requirement)
 *
 * No configuration needed - always enabled with security defaults.
 */
export function createRequestLogger() {
  return async (ctx: Context, next: Next) => {
    const requestId = generateRequestId();
    const startTime = Date.now();

    try {
      // Capture and log request details
      const logData = await captureRequest(ctx, requestId);

      console.log(
        `[REQUEST] ${requestId}`,
        JSON.stringify(logData, null, 2)
      );

      // Continue to next middleware/handler
      await next();

      // Log response details
      const latencyMs = Date.now() - startTime;
      console.log(
        `[RESPONSE] ${requestId} status=${ctx.res.status} latency=${latencyMs}ms`
      );
    } catch (error) {
      const latencyMs = Date.now() - startTime;
      console.error(
        `[REQUEST_ERROR] ${requestId} error=${error} latency=${latencyMs}ms`
      );
      throw error;
    }
  };
}
