/**
 * J0: prisma/seed.ts runs main() on import, so this reads the source. The seed writes no SecurityNews severity,
 * tags, metadata or affectedProducts, no User timezone or language, and no team settings (nothing reads them).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';

const src = readFileSync(join(process.cwd(), 'prisma/seed.ts'), 'utf8');

describe('prisma/seed.ts writes no unused columns', () => {
  it.each([
    ['severity', /^\s*severity\s*:/m],
    ['tags', /^\s*tags\s*:/m],
    ['metadata', /^\s*metadata\s*:/m],
    ['affectedProducts', /^\s*affectedProducts\s*:/m],
    ['timezone', /^\s*timezone\s*:/m],
    ['language', /^\s*language\s*:/m],
  ])('does not set %s', (_name, re) => {
    expect(src).not.toMatch(re);
  });

  it('does not set settings on a team (only on notification settings)', () => {
    const teams = [
      ...src.matchAll(/prisma\.team\.upsert\(\{[\s\S]*?\n  \}\);/g),
    ];
    expect(teams.length).toBeGreaterThan(0);
    for (const m of teams) expect(m[0]).not.toMatch(/\bsettings\s*:/);
  });
});
