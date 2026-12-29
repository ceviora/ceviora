// @vitest-environment node
/**
 * The CI check slots against the database connection pool (TPA-2 of #432, decision 01a24cfd). A check holds a
 * connection and may briefly take a second one, so more than half of the pool in CI check slots can starve the rest
 * of the API. The server warns once at start; nothing is clamped and no value is logged.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ciCheckPoolProblem } from '@/app/lib/supply-chain/ci-check-capacity';
import { databaseConnectionLimit } from '@/app/lib/prisma';

describe('ciCheckPoolProblem', () => {
  it.each([
    [4, 25, false],
    [12, 25, false],
    [13, 25, true],
    [1, 2, false],
    [1, 1, true],
    [50, 25, true],
  ])('max %i against a pool of %i warns: %s', (max, pool, warns) => {
    expect(ciCheckPoolProblem(max, pool) !== null).toBe(warns);
  });

  it('names both variables and leaves the values out', () => {
    const problem = ciCheckPoolProblem(137, 211)!;
    expect(problem).toContain('CI_CHECK_MAX_CONCURRENCY');
    expect(problem).toContain('DATABASE_CONNECTION_LIMIT');
    expect(problem).not.toMatch(/137|211/);
  });
});

describe('databaseConnectionLimit', () => {
  it('reads DATABASE_CONNECTION_LIMIT, with 25 for unset and unusable values', () => {
    expect(databaseConnectionLimit({})).toBe(25);
    expect(databaseConnectionLimit({ DATABASE_CONNECTION_LIMIT: '40' })).toBe(
      40
    );
    for (const bad of ['0', '-1', '10s', ''])
      expect(databaseConnectionLimit({ DATABASE_CONNECTION_LIMIT: bad })).toBe(
        25
      );
  });
});

describe('the server warns at start', () => {
  it('compares the CI check slots with the pool and warns, without refusing the start', () => {
    const server = readFileSync(
      join(__dirname, '..', '..', '..', 'server.ts'),
      'utf8'
    );
    expect(server).toMatch(
      /ciCheckPoolProblem\(\s*ciCheckMaxConcurrency\(\),\s*databaseConnectionLimit\(\)\s*\)/
    );
    expect(server).toContain('if (poolProblem) logger.warn(poolProblem);');
  });
});
