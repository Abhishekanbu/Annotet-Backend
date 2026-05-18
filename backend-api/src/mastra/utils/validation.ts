/**
 * Input validation and sanitization utilities.
 * Provides centralized validation logic for user inputs, project names, and queries.
 *
 * @module validation
 * @description Prevents injection attacks, validates input constraints, and sanitizes user data
 */

/**
 * Result of validation operation.
 */
export interface ValidationResult {
  /** Whether the input is valid */
  isValid: boolean;
  /** Error message if validation failed */
  error?: string;
  /** Sanitized version of the input (trimmed, normalized) */
  sanitized?: string;
}

/**
 * Validates and sanitizes general user input for queries and questions.
 * Checks for:
 * - Empty/null inputs
 * - Excessive whitespace
 * - Control characters (security risk)
 * - Length constraints
 *
 * @param input - User input string to validate
 * @param maxLength - Maximum allowed length (default: 500)
 * @returns Validation result with sanitized input
 * @example
 * ```typescript
 * const result = validateUserInput(userInput, 500);
 * if (!result.isValid) {
 *   throw new Error(result.error);
 * }
 * const safeInput = result.sanitized;
 * ```
 */
export function validateUserInput(
  input: string,
  maxLength: number = 500
): ValidationResult {
  // Check empty/null
  if (!input || typeof input !== 'string') {
    return { isValid: false, error: 'Input is required' };
  }

  // Check length before trimming (prevents whitespace DoS)
  if (input.length > maxLength) {
    return {
      isValid: false,
      error: `Input too long (max ${maxLength} characters, got ${input.length})`,
    };
  }

  // Trim whitespace
  const trimmed = input.trim();

  // Check empty after trimming
  if (trimmed.length === 0) {
    return {
      isValid: false,
      error: 'Input cannot be only whitespace',
    };
  }

  // Check for dangerous control characters
  // Allow: \n (newline), \r (carriage return), \t (tab)
  // Block: \x00-\x08, \x0B-\x0C, \x0E-\x1F, \x7F (other control chars)
  const dangerousControlChars = /[\x00-\x08\x0B-\x0C\x0E-\x1F\x7F]/;
  if (dangerousControlChars.test(input)) {
    return {
      isValid: false,
      error: 'Input contains invalid control characters',
    };
  }

  return {
    isValid: true,
    sanitized: trimmed,
  };
}

/**
 * Validates project name format.
 * Project names must be:
 * - Alphanumeric characters
 * - Hyphens (-) for separation
 * - Underscores (_) for internal naming
 * - Forward slashes (/) for hierarchical names (e.g., org/repo)
 *
 * @param projectName - Project name to validate
 * @returns Validation result with sanitized project name
 * @example
 * ```typescript
 * const result = validateProjectName('schl cmdm');
 * if (result.isValid) {
 *   const projectId = result.sanitized;
 * }
 * ```
 */
export function validateProjectName(projectName: string): ValidationResult {
  // First, validate basic input constraints
  const baseValidation = validateUserInput(projectName, 200);
  if (!baseValidation.isValid) {
    return baseValidation;
  }

  // Project names should be alphanumeric with hyphens/underscores/slashes
  // Allow spaces for synonym matching (e.g., "schl cmdm")
  // Allow commas for multi-platform selection (e.g., "Windows Server, Linux Server")
  const validPattern = /^[a-zA-Z0-9_\-\/\s,]+$/;
  if (!validPattern.test(baseValidation.sanitized!)) {
    return {
      isValid: false,
      error:
        'Project name can only contain letters, numbers, hyphens, underscores, slashes, and spaces',
    };
  }

  return {
    isValid: true,
    sanitized: baseValidation.sanitized,
  };
}

/**
 * Validates card name for Cards API.
 * Ensures only known card types are requested.
 *
 * @param cardName - Card name to validate
 * @returns Validation result
 * @example
 * ```typescript
 * const result = validateCardName('operational');
 * if (!result.isValid) {
 *   return ctx.json({ error: result.error }, 400);
 * }
 * ```
 */
export function validateCardName(cardName: string): ValidationResult {
  const baseValidation = validateUserInput(cardName, 50);
  if (!baseValidation.isValid) {
    return baseValidation;
  }

  const normalized = baseValidation.sanitized!.toLowerCase();
  const validCardNames = [
    'application_info',
    'operational',
    'quality',
    'code_quality', // Alias for 'quality'
    'functional',
    'functional_defects', // Alias for 'functional'
    'performance',
    'sprintdata',
    'sprint_data', // Alias for 'sprintdata'
    'sprint', // Alias for 'sprintdata'
    'vulnerability', // Platform Vulnerability Dashboard
    'vulnerabilities', // Alias for 'vulnerability'
    'vuln', // Alias for 'vulnerability'
    'umbrella', // Cisco Umbrella DNS Security (org-wide)
    'sentinelone', // SentinelOne Endpoint Security (org-wide)
    'silverfort', // Silverfort Identity Security (org-wide)
    'dynatrace', // Dynatrace logs and metrics (org-wide)
    'datadog', // DataDog logs and APM (org-wide)
    'silverfort_data', // Silverfort alerts and auth logs (org-wide)
    'itam_data', // ITAM assets and CIs (org-wide)
    'jira_tickets', // Jira tickets (org-wide)
    'jira_data', // Raw Jira demo tables (direct Postgres)
    'servicenow_data', // Raw ServiceNow demo tables (direct Postgres)
    'all',
    'dashboard', // Alias for 'all'
  ];

  if (!validCardNames.includes(normalized)) {
    return {
      isValid: false,
      error: `Invalid card name. Must be one of: ${validCardNames.filter(name => !name.includes('_')).join(', ')}`,
    };
  }

  return {
    isValid: true,
    sanitized: normalized,
  };
}

/**
 * Sanitizes time period input for queries.
 * Ensures time period is within reasonable bounds.
 *
 * @param timePeriod - Time period in days (number or 'NA')
 * @returns Validation result
 * @example
 * ```typescript
 * const result = validateTimePeriod(90);
 * if (result.isValid) {
 *   const days = parseInt(result.sanitized!);
 * }
 * ```
 */
export function validateTimePeriod(
  timePeriod: number | 'NA'
): ValidationResult {
  if (timePeriod === 'NA' || timePeriod === null || timePeriod === undefined) {
    return {
      isValid: true,
      sanitized: 'NA',
    };
  }

  if (typeof timePeriod !== 'number') {
    return {
      isValid: false,
      error: 'Time period must be a number or "NA"',
    };
  }

  if (!Number.isInteger(timePeriod) || timePeriod < 1) {
    return {
      isValid: false,
      error: 'Time period must be a positive integer',
    };
  }

  // Reasonable upper bound: 2 years
  if (timePeriod > 730) {
    return {
      isValid: false,
      error: 'Time period cannot exceed 730 days (2 years)',
    };
  }

  return {
    isValid: true,
    sanitized: String(timePeriod),
  };
}

/**
 * Validates email format (basic check).
 *
 * @param email - Email address to validate
 * @returns Validation result
 * @example
 * ```typescript
 * const result = validateEmail(user_email);
 * if (!result.isValid) {
 *   return ctx.json({ error: 'Invalid email' }, 400);
 * }
 * ```
 */
export function validateEmail(email: string): ValidationResult {
  const baseValidation = validateUserInput(email, 254); // RFC 5321 max length
  if (!baseValidation.isValid) {
    return baseValidation;
  }

  // Basic email pattern (not RFC-compliant, but good enough for validation)
  const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!emailPattern.test(baseValidation.sanitized!)) {
    return {
      isValid: false,
      error: 'Invalid email format',
    };
  }

  return {
    isValid: true,
    sanitized: baseValidation.sanitized!.toLowerCase(), // Normalize to lowercase
  };
}

// ============================================================================
// Swagger/OpenAPI Placeholder Validation (Added 2026-01-05 for P1 Fix #3)
// ============================================================================

/**
 * Check if a value is an invalid Swagger placeholder or empty
 *
 * Swagger/OpenAPI sends literal type hints like "string", "number", "boolean"
 * when fields are unfilled in the UI. This function detects these placeholders
 * along with other common invalid values.
 *
 * @param value - The value to check
 * @returns true if the value is invalid/placeholder, false otherwise
 *
 * @example
 * ```typescript
 * isInvalidPlaceholder("string")      // true
 * isInvalidPlaceholder("undefined")   // true
 * isInvalidPlaceholder("null")        // true
 * isInvalidPlaceholder("")            // true
 * isInvalidPlaceholder("CMDM")        // false
 * isInvalidPlaceholder(undefined)     // true
 * isInvalidPlaceholder(null)          // true
 * ```
 */
export function isInvalidPlaceholder(value: any): boolean {
  // Handle null/undefined
  if (!value) return true;

  // List of invalid Swagger placeholder values
  const invalids = [
    'undefined',
    'null',
    'NA',
    'string',
    'number',
    'boolean',
    'object',
    'array',
    '',
  ];

  // Convert to string and check (case-insensitive)
  return invalids.includes(String(value).toLowerCase());
}

/**
 * Sanitize optional string parameter with default fallback
 *
 * This function checks if a value is invalid (using isInvalidPlaceholder)
 * and returns a default value if so. Useful for API endpoints with optional
 * parameters that should have a default behavior.
 *
 * @param value - The value to sanitize
 * @param defaultValue - The default value to return if invalid (default: 'all')
 * @returns The sanitized value or the default
 *
 * @example
 * ```typescript
 * // Vulnerability type filtering (defaults to "all")
 * const safeType = sanitizeOptionalString(vulnerabilityType, "all");
 *
 * // Severity filtering (defaults to "all")
 * const safeSeverity = sanitizeOptionalString(severity, "all");
 *
 * // Project name validation (defaults to empty string)
 * const safeProject = sanitizeOptionalString(projectName, "");
 * ```
 */
export function sanitizeOptionalString(
  value: any,
  defaultValue: string = 'all'
): string {
  return isInvalidPlaceholder(value) ? defaultValue : String(value);
}

/**
 * Validate and sanitize an array of optional strings
 *
 * Filters out invalid placeholder values from an array of strings.
 * Useful for endpoints that accept multiple optional parameters.
 *
 * @param values - Array of values to sanitize
 * @returns Array with invalid values removed
 *
 * @example
 * ```typescript
 * const projects = ["CMDM", "string", "SFDC", "undefined"];
 * const safe = sanitizeOptionalArray(projects);
 * // Result: ["CMDM", "SFDC"]
 * ```
 */
export function sanitizeOptionalArray(values: any[]): string[] {
  if (!Array.isArray(values)) return [];

  return values
    .filter(v => !isInvalidPlaceholder(v))
    .map(v => String(v));
}

/**
 * Check if a numeric value is valid
 *
 * Validates that a value is a valid number (not NaN, not Infinity).
 * Also checks for Swagger placeholder strings like "number".
 *
 * @param value - The value to check
 * @returns true if valid number, false otherwise
 *
 * @example
 * ```typescript
 * isValidNumber(42)         // true
 * isValidNumber("42")       // true
 * isValidNumber("number")   // false
 * isValidNumber(NaN)        // false
 * isValidNumber(Infinity)   // false
 * ```
 */
export function isValidNumber(value: any): boolean {
  if (isInvalidPlaceholder(value)) return false;

  const num = Number(value);
  return !isNaN(num) && isFinite(num);
}

/**
 * Sanitize optional number parameter with default fallback
 *
 * @param value - The value to sanitize
 * @param defaultValue - The default value to return if invalid
 * @returns The sanitized number or the default
 *
 * @example
 * ```typescript
 * const safeDays = sanitizeOptionalNumber(last_n_days, 30);
 * const safeLimit = sanitizeOptionalNumber(limit, 100);
 * ```
 */
export function sanitizeOptionalNumber(
  value: any,
  defaultValue: number
): number {
  return isValidNumber(value) ? Number(value) : defaultValue;
}
