import { describe, expect, it } from 'vitest';
import { parseUvLock } from '../../../cli/lib/lockfile.mjs';
import {
  dep,
  reg,
  root,
  uvLock,
} from '../../fixtures/python-lockfiles/builders';

// The absolute time of a parse depends on the load of the machine, so the walk is held to a bound relative to a lock
// of the same size whose dependencies name one version each (decision 01a25f1c records why a limit in seconds is not
// enough). A walk that expanded a name once per dependent would be about 20 times the base; a linear one is about 1.
const COUNT = 30_000;

/** 30000 packages that each depend on `multi`, a name with 30000 versions; by name and version, or by name too */
const lockText = (byName: boolean) => {
  const packages = [];
  for (let v = 0; v < COUNT; v++) packages.push(reg('multi', `1.${v}`));
  const rootDeps = [];
  for (let i = 0; i < COUNT; i++) {
    const deps = byName
      ? [dep('multi'), dep('multi', '1.3')]
      : [dep('multi', '1.3'), dep('multi', '1.4')];
    packages.push(reg(`p-${i}`, '1.0', deps));
    rootDeps.push(dep(`p-${i}`));
  }
  packages.push(root({ dependencies: rootDeps }));
  return uvLock(packages);
};

/** The shortest of three parses, in ms: the least disturbed by other work on the machine */
const fastest = (text: string) => {
  let best = Infinity;
  for (let run = 0; run < 3; run++) {
    const started = performance.now();
    parseUvLock(text, new Map());
    best = Math.min(best, performance.now() - started);
  }
  return best;
};

describe('uv.lock: a name that many packages depend on is walked once', () => {
  it('reads dependencies by name in a time close to dependencies by name and version', () => {
    const base = lockText(false);
    const byName = lockText(true);
    expect(byName.length).toBeLessThan(base.length * 1.1);
    const ratio = fastest(byName) / fastest(base);
    expect(ratio).toBeLessThan(5);
  }, 120_000);
});
