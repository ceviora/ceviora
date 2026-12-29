// @vitest-environment node
// The definitions with a partial package list (match.partial) ship too: the card they give is always incomplete.
// Public copy (oss/overlay): the check that compares this manifest with the overlay one stays in the private repository,
// since oss/ is not part of the published tree. In the published tree, cli/package.json is that overlay copy.
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// vitest runs from the repository root; in the private repository this copy then reads the private cli/ (a duplicate run).
const cliDir = resolve(process.cwd(), 'cli');
const manifest = JSON.parse(readFileSync(join(cliDir, 'package.json'), 'utf8'));
const files = readdirSync(join(cliDir, 'incidents')).filter(f =>
  f.endsWith('.json')
);
const partial = files.filter(
  f =>
    JSON.parse(readFileSync(join(cliDir, 'incidents', f), 'utf8')).match
      ?.partial === true
);

describe('partial incident definitions are published, and never read as complete', () => {
  it.each(partial)('%s says in "unverified" why its list is partial', f => {
    const d = JSON.parse(readFileSync(join(cliDir, 'incidents', f), 'utf8'));
    expect(d.match.partial).toBe(true); // the card is incomplete (exit 2): replay-partial-definition.test.ts
    expect(d.unverified[0]).toMatch(/^match\.partial is true: /);
  });

  it('there are partial definitions, and "files" leaves none out', () => {
    expect(partial.length).toBeGreaterThan(0);
    expect(manifest.files).toContain('incidents');
    expect(
      manifest.files.filter((e: string) => e.startsWith('!incidents/'))
    ).toEqual([]);
  });
});
