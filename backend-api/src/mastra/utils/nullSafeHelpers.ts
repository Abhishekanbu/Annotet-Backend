/**
 * Null-safe utility functions
 */

export function safeJoin(
  arr: any[] | null | undefined,
  separator: string = ', '
): string {
  if (!arr || !Array.isArray(arr) || arr.length === 0) return '';
  return arr.filter(Boolean).join(separator);
}

export function safeGetNested(
  obj: any,
  path: string,
  defaultValue: any = undefined
): any {
  const keys = path.split('.');
  let current = obj;

  for (const key of keys) {
    if (current === null || current === undefined || !(key in current)) {
      return defaultValue;
    }
    current = current[key];
  }

  return current ?? defaultValue;
}
