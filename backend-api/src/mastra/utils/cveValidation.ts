/**
 * CVE code validation utilities.
 * Format: CVE-YYYY-NNNNN (YYYY=1999-current+1, NNNNN=4+ digits)
 */

const CVE_REGEX = /^CVE-\d{4}-\d{4,}$/;

export function isValidCVE(code: string | null | undefined): code is string {
  if (!code || typeof code !== 'string') return false;
  const trimmed = code.trim();
  if (!CVE_REGEX.test(trimmed)) return false;

  const year = parseInt(trimmed.substring(4, 8));
  const currentYear = new Date().getFullYear();
  return year >= 1999 && year <= currentYear + 1;
}

export function validateCVEArray(
  codes: (string | null | undefined)[] | null | undefined
): string[] {
  if (!codes || !Array.isArray(codes)) return [];
  return codes.filter(isValidCVE).map(code => code!.trim().toUpperCase());
}

export function logInvalidCVEs(
  codes: (string | null | undefined)[] | null | undefined,
  context: string
): void {
  if (!codes || !Array.isArray(codes)) return;
  const invalid = codes.filter(code => code && !isValidCVE(code));
  if (invalid.length > 0) {
    console.warn(`[CVEValidation] ${context}: Found ${invalid.length} invalid CVE codes: ${invalid.join(', ')}`);
  }
}
