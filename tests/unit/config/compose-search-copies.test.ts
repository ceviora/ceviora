// @vitest-environment node
/**
 * Three tests find the compose files the same way, each with its own copy of the name pattern and the skipped
 * directories: compose-extends-guard, login-rate-limit-compose-forms and compose-ports-loopback. Folding them into one
 * helper would change the existing tests, so the copies stay (TDA-3 / TDA-6, decision 01a24cfd). A copy that drifts
 * would make one of them miss a compose file without failing, so this pins that the three copies agree.
 * The dot directories are skipped in two ways that already differed before this test: login-rate-limit-compose-forms
 * skips every directory starting with `.` in its walk, the other two list `.git` and `.claude`. Only the names that do
 * not start with `.` are compared here.
 * Revisit (helper in a new file) when a fourth copy is needed or this test fails.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '..', '..', '..');
const COPIES = [
  'tests/unit/e2e/compose-extends-guard.test.ts',
  'tests/unit/e2e/login-rate-limit-compose-forms.test.ts',
  'tests/unit/config/compose-ports-loopback.test.ts',
];

/** The pattern literal and the sorted names of the skipped directories, whitespace ignored. */
function definitions(file: string): { pattern: string; skipped: string[] } {
  const text = readFileSync(join(ROOT, file), 'utf8');
  const pattern = /const COMPOSE_FILE = (\/.+\/[a-z]*);/.exec(text)?.[1];
  const set = /const SKIPPED_DIRS = new Set\(\[([\s\S]*?)\]\)/.exec(text)?.[1];
  if (pattern === undefined || set === undefined)
    throw new Error(`${file}: COMPOSE_FILE or SKIPPED_DIRS not found`);
  const skipped = [...set.matchAll(/'([^']*)'/g)]
    .map(m => m[1]!)
    .filter(name => !name.startsWith('.'))
    .sort();
  return { pattern: pattern.replace(/\s+/g, ''), skipped };
}

describe('the copies of the compose file search', () => {
  it('define the same name pattern and the same skipped directories', () => {
    const [first, ...rest] = COPIES.map(definitions);
    expect(first!.skipped.length).toBeGreaterThan(0);
    for (const other of rest) expect(other).toEqual(first);
  });
});
