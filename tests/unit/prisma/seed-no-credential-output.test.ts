// @vitest-environment node
/**
 * prisma/seed-auth.ts must not print the credentials it creates (SEC-10): no console.* line with an e-mail address,
 * "password" or a slash-joined login pair.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';

describe('prisma/seed-auth.ts output', () => {
  const src = readFileSync(
    join(__dirname, '..', '..', '..', 'prisma', 'seed-auth.ts'),
    'utf8'
  );
  const consoleLines = src.split('\n').filter(l => /console\.\w+\(/.test(l));

  it('has console lines (the check is not vacuous)', () => {
    expect(consoleLines.length).toBeGreaterThan(0);
  });

  it('prints no credentials', () => {
    for (const line of consoleLines) {
      expect(line).not.toMatch(/@[\w.-]+\.\w+/);
      expect(line).not.toMatch(/pass(word)?/i);
      expect(line).not.toMatch(/\w+ \/ \S+/);
    }
  });
});
