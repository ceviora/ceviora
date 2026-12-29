// @vitest-environment node
/**
 * None of the seed scripts may print credentials (TDA-12): no console.* line with an e-mail address, "password" or a
 * slash-joined login pair. Extends seed-no-credential-output.test.ts (seed-auth.ts only) to all three seeds.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';

const SEEDS = ['seed.ts', 'seed-auth.ts', 'seed-users-fix.ts'];

describe.each(SEEDS)('prisma/%s output', name => {
  const src = readFileSync(
    join(__dirname, '..', '..', '..', 'prisma', name),
    'utf8'
  );
  const consoleLines = src.split('\n').filter(l => /console\.\w+\(/.test(l));

  it('has console lines (the check is not vacuous)', () => {
    expect(consoleLines.length).toBeGreaterThan(0);
  });

  it.each(consoleLines.map(l => [l.trim()]))(
    'prints no credentials: %s',
    line => {
      expect(line).not.toMatch(/@[\w.-]+\.\w+/);
      expect(line).not.toMatch(/pass(word)?/i);
      expect(line).not.toMatch(/\w+ \/ \S+/);
    }
  );
});
