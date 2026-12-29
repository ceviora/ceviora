// @vitest-environment node
/** A partial definition may ship, but only when it says why its list is partial. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkIncidents } from '../../../scripts/check-cli-tarball.mjs';

let root: string | null = null;
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = null;
});
const check = (definition: object) => {
  root = mkdtempSync(join(tmpdir(), 'ceviora-partial-'));
  mkdirSync(join(root, 'incidents'));
  writeFileSync(join(root, 'incidents/a.json'), JSON.stringify(definition));
  return checkIncidents(root);
};
const match = { npm: ['b@1.0.0'], partial: true };

describe('checkIncidents and partial definitions', () => {
  it('accepts one that says why', () => {
    expect(
      check({ match, unverified: ['match.partial is true: no list exists.'] })
    ).toEqual([]);
  });

  it.each([
    ['no notes', undefined],
    ['another note', ['period.end: assumed.']],
    ['an empty reason', ['match.partial is true: ']],
    ['a text instead of a list', 'match.partial is true: no list exists.'],
  ])('refuses one with %s', (_, unverified) => {
    expect(check({ match, unverified })).toEqual([
      expect.stringContaining('incidents/a.json is a partial definition'),
    ]);
  });

  it('every definition of the repository passes', () => {
    expect(checkIncidents(resolve('cli'))).toEqual([]);
  });
});
