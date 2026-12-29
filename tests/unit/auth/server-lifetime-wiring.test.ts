/**
 * server.ts only routes the result of startupLifetimeChecks: problems are refused in production (they go into
 * `warnings`), warnings are logged.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('server.ts access token lifetime wiring', () => {
  const src = readFileSync(resolve(__dirname, '../../../server.ts'), 'utf8');

  it('calls startupLifetimeChecks', () => {
    expect(src).toContain('startupLifetimeChecks(');
  });
  it('puts the problems where production refuses to start', () => {
    expect(src).toContain('warnings.push(...lifetime.problems)');
  });
  it('logs the warnings', () => {
    expect(src).toContain('for (const w of lifetime.warnings) logger.warn(w)');
  });
});
