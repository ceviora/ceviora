import { defineConfig, globalIgnores } from 'eslint/config';
import nextVitals from 'eslint-config-next/core-web-vitals';
import globals from 'globals';

export default defineConfig([
  ...nextVitals,
  {
    languageOptions: {
      globals: {
        ...globals.browser,
        ...globals.node,
        ...globals.es2022,
      },
    },
  },
  {
    rules: {
      // useLoad takes the inputs of its fetcher as `deps`, like useEffect
      'react-hooks/exhaustive-deps': ['warn', { additionalHooks: '^useLoad$' }],
    },
  },
  {
    // Application code logs through @/app/lib/monitoring/logger (secrets and PII are masked there). The logger
    // implementations disable the rule per line, and so do lines pinned by an existing test (the file that
    // pins them is named in the disable reason); tests/unit/logging/console-paths-redaction.test.ts lists them.
    files: [
      'app/**/*.{ts,tsx}',
      'lib/**/*.{ts,tsx}',
      'contexts/**/*.{ts,tsx}',
      'hooks/**/*.{ts,tsx}',
      'proxy.ts',
      'server.ts',
      'worker.ts',
      'worker-healthcheck.ts',
    ],
    ignores: ['**/__tests__/**', '**/*.{test,spec}.{ts,tsx}'],
    rules: { 'no-console': 'error' },
  },
  {
    // A string that contains `word?.word` is a damaged code rewrite (for example a host name 'cisa?.gov' that
    // matches nothing). Optional chaining belongs in code, not in text.
    files: ['**/*.{ts,tsx,mjs,js,cjs}'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: 'Literal[value=/\\w\\?\\.\\w/]',
          message:
            'Text with an optional-chaining dot between two words looks like a damaged rewrite of a plain dot.',
        },
        {
          selector: 'TemplateElement[value.raw=/\\w\\?\\.\\w/]',
          message:
            'Template text with an optional-chaining dot between two words looks like a damaged rewrite of a plain dot.',
        },
      ],
    },
  },
  {
    // Not type-checked, and part of it runs only in the browser: a misspelled name would reach the page.
    files: ['landing-page/src/**/*.{js,mjs}'],
    rules: { 'no-undef': 'error', 'no-unused-vars': 'error' },
  },
  globalIgnores([
    'node_modules/**',
    '.next/**',
    '.next.backup/**',
    'app.backup.*/**',
    'lib/generated/**',
    'dist/**',
    'coverage/**',
    '**/*.d.ts',
    'public/**',
    '.storybook/**',
    'storybook-static/**',
    'playwright-report/**',
    'test-results/**',
  ]),
]);
