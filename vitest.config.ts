import { defineConfig, configDefaults } from 'vitest/config';
import path from 'path';

export default defineConfig({
  test: {
    globals: true,
    environment: 'jsdom',
    setupFiles: ['./tests/setup.ts'],
    // once per run: resets a throwaway DB only when tests/helpers/db-reset-guard.ts allows it (SEC-12)
    globalSetup: ['./tests/global-setup.ts'],
    // e2e/** is Playwright (*.spec.ts); app.backup.* was a stale copy of app/ (removed 2026-11-10; kept here as a guard)
    exclude: [
      ...configDefaults.exclude,
      'e2e/**',
      'app.backup.*/**',
      'playwright-report/**',
    ],
    typecheck: {
      tsconfig: './tsconfig.json',
    },
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html', 'lcov'],
      exclude: [
        'node_modules/**',
        'dist/**',
        '**/*.config.ts',
        '**/*.config.js',
        '**/types/**',
        '**/*.d.ts',
        'tests/**',
        'e2e/**',
        '.next/**',
        'coverage/**',
        // runs only inside a worker thread, where coverage cannot see it (its logic is lockfile-parse.mjs)
        'app/lib/github-app/lockfile-thread.mjs',
      ],
      thresholds: {
        branches: 85,
        functions: 85,
        lines: 85,
        statements: 85,
      },
    },
    testTimeout: 30000,
    hookTimeout: 30000,
    // Performance optimization: Enable parallel execution
    // (poolOptions was removed in Vitest 4; isolation is controlled by the top-level `isolate` below)
    pool: 'threads',
    // Enable concurrent test execution
    maxConcurrency: 16,
    // Performance monitoring
    benchmark: {
      outputFile: './test-results/benchmark.json',
    },
    // Each test file gets its own module registry, env and globals. With `isolate: false` a vi.mock, a stubbed global
    // (process.on), a prom-client metric or a DOM left behind by one file broke the files that ran after it in the same
    // worker (2026-11-12: 38-42 failing files, most of them passing alone). This is for correctness; it also lowers the
    // memory a worker keeps. Run time is not the reason (it was 40 s against 87 s once, not a claim).
    isolate: true,
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, '.'),
    },
  },
});
