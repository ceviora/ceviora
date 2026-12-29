// @ts-check
/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
const config = {
  packageManager: 'pnpm',
  reporters: ['html', 'clear-text', 'progress', 'json'],
  testRunner: 'vitest',
  testRunnerNodeArgs: ['--loader=tsx'],
  coverageAnalysis: 'perTest',
  
  // Mutation score thresholds
  thresholds: {
    high: 90,
    low: 70,
    break: 60
  },
  
  // Files to mutate
  mutate: [
    'lib/**/*.ts',
    'app/api/**/*.ts',
    '!lib/**/*.test.ts',
    '!lib/**/*.spec.ts',
    '!**/*.d.ts',
    '!**/node_modules/**',
    '!**/dist/**',
    '!**/coverage/**',
    '!**/.next/**'
  ],
  
  // Test files
  testFiles: [
    'tests/**/*.test.ts',
    'tests/**/*.spec.ts'
  ],
  
  // Files to include in the test run but not mutate
  files: [
    'lib/**/*.ts',
    'app/**/*.ts',
    'tests/**/*.ts',
    'package.json',
    'tsconfig.json',
    'vitest.config.ts'
  ],
  
  // Security-focused mutations
  mutator: {
    excludedMutations: [
      // Don't mutate console.log statements (needed for security logging)
      'ConsoleMutation',
      // Don't mutate regex patterns (security validation depends on them)
      'RegexMutation'
    ]
  },
  
  // Security test priorities
  testFramework: 'vitest',
  vitest: {
    configFile: 'vitest.config.ts'
  },
  
  // Timeout for test runs
  timeoutMS: 30000,
  timeoutFactor: 2,
  
  // Ignore patterns for performance
  ignoredByPattern: [
    '**/node_modules/**',
    '**/.next/**',
    '**/dist/**',
    '**/coverage/**',
    '**/reports/**',
    '**/*.d.ts'
  ],
  
  // HTML report configuration
  htmlReporter: {
    baseDir: 'reports/mutation'
  },
  
  // JSON report for CI integration
  jsonReporter: {
    fileName: 'reports/mutation/mutation-report.json'
  },
  
  // Clear text report for console output
  clearTextReporter: {
    allowColor: true,
    allowEmojis: true,
    logTests: false,
    reportTests: true,
    maxTestsToLog: 3
  },
  
  // Incremental mode for faster runs
  incremental: true,
  incrementalFile: 'reports/mutation/.stryker-tmp/incremental.json',
  
  // Plugins
  plugins: [
    '@stryker-mutator/vitest-runner',
    '@stryker-mutator/typescript-checker'
  ],
  
  // TypeScript checker
  checkers: ['typescript'],
  tsconfigFile: 'tsconfig.json',
  
  // Logging
  logLevel: 'info',
  fileLogLevel: 'debug',
  
  // Build command for complex builds
  buildCommand: 'pnpm build',
  
  // Dry run mode for testing configuration
  dryRunOnly: false,
  
  // Security-specific configuration
  tempDirName: '.stryker-tmp',
  cleanTempDir: true,
  
  // Concurrency for performance
  concurrency: 4,
  concurrencyPerCore: 2,
  
  // Advanced options
  allowConsoleColors: true,
  dashboard: {
    project: 'github.com/ceviora/ceviora',
    version: 'main',
    module: 'security-monitoring'
  }
};

export default config;