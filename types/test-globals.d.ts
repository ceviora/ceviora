/**
 * Test framework global type definitions - Emergency TypeScript Remediation
 * Provides global test functions for Vitest
 */

import { vi } from 'vitest';

declare global {
  // Vitest globals
  const describe: typeof import('vitest')['describe'];
  const it: typeof import('vitest')['it'];
  const test: typeof import('vitest')['test'];
  const expect: typeof import('vitest')['expect'];
  const beforeEach: typeof import('vitest')['beforeEach'];
  const afterEach: typeof import('vitest')['afterEach'];
  const beforeAll: typeof import('vitest')['beforeAll'];
  const afterAll: typeof import('vitest')['afterAll'];
  const vi: typeof import('vitest')['vi'];
  
  // Additional test utilities
  const suite: typeof import('vitest')['suite'];
  const bench: typeof import('vitest')['bench'];
}

// Test environment utilities
export interface TestEnvironment {
  NODE_ENV?: string;
  [key: string]: string | undefined;
}

export function createTestEnvironment(env: TestEnvironment): NodeJS.ProcessEnv {
  return { ...process.env, ...env };
}

export function withTestEnvironment<T>(env: TestEnvironment, fn: () => T): T {
  const originalEnv = process.env;
  try {
    process.env = createTestEnvironment(env);
    return fn();
  } finally {
    process.env = originalEnv;
  }
}

export {};