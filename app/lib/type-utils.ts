/**
 * Type Utility Functions - Phase 2C
 * Common utilities to resolve TypeScript compilation errors
 */

// Type guards for safer type checking
export function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function isNumber(value: unknown): value is number {
  return typeof value === 'number' && !isNaN(value);
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isError(value: unknown): value is Error {
  return value instanceof Error;
}

// Safe property access
export function safeGet<T>(obj: unknown, key: string): T | undefined {
  if (isObject(obj) && key in obj) {
    return obj[key] as T;
  }
  return undefined;
}

// Convert unknown to string safely
function safeStringify(value: unknown): string {
  if (isString(value)) return value;
  if (isNumber(value)) return value.toString();
  if (value === null || value === undefined) return '';

  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function getErrorMessage(error: unknown): string {
  if (isError(error)) return error.message;
  return safeStringify(error);
}

// Run an operation and fall back to a value when it throws
export function safeExecute<T>(
  operation: () => T,
  fallback: T,
  errorLogger?: (error: unknown) => void
): T {
  try {
    return operation();
  } catch (error) {
    if (errorLogger) {
      errorLogger(error);
    }
    return fallback;
  }
}

export function safeAsyncExecute<T>(
  operation: () => Promise<T>,
  fallback: T,
  errorLogger?: (error: unknown) => void
): Promise<T> {
  return operation().catch(error => {
    if (errorLogger) {
      errorLogger(error);
    }
    return fallback;
  });
}
