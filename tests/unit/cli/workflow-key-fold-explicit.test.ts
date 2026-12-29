// @vitest-environment node
/**
 * Keys that reach the fold memory and the layers of `npm_config_ignore_scripts`: an explicit key (`? "..."` then `: 1`)
 * is not cut at 1024 characters as an implicit one is, so a long key gets to the fold, and many spellings in the
 * workflow env are read once per scope, not copied into every job (ADR-0028 section 2).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { auditDirectory } from '../../../cli/lib/workflow-audit.mjs';

const SHA = 'a'.repeat(40);
const sandboxes: string[] = [];
afterAll(() => {
  for (const d of sandboxes) rmSync(d, { recursive: true, force: true });
});

type Found = { rule: string; severity: string };

function run(text: string) {
  const dir = mkdtempSync(join(tmpdir(), 'cvr-keyfold2-'));
  sandboxes.push(dir);
  const wf = join(dir, '.github/workflows');
  mkdirSync(wf, { recursive: true });
  writeFileSync(join(wf, 't.yml'), text);
  return auditDirectory(wf, { public: false });
}

const cpuMs = (fn: () => void) => {
  const before = process.threadCpuUsage();
  fn();
  const used = process.threadCpuUsage(before);
  return (used.user + used.system) / 1000;
};

const checkoutSteps = (withBlock: string) =>
  `      - uses: actions/checkout@${SHA}\n        with:\n${withBlock}`;
const workflow = (on: string, steps: string) =>
  `name: t\non: ${on}\npermissions: {}\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n${steps}`;

/** Distinct long non-ASCII explicit keys, one workflow each: more characters than the fold memory holds in all. */
const flood = () => {
  for (let f = 0; f < 6; f++) {
    const keys = Array.from(
      { length: 9 },
      (_, i) =>
        `          ? ${JSON.stringify('ſ'.repeat(50_000) + `${f}_${i}`)}\n          : 1\n`
    ).join('');
    const result = run(workflow('push', checkoutSteps(keys)));
    expect(result.errors).toEqual([]);
  }
};

describe('explicit keys that reach the fold memory', () => {
  it('are read without an error, whatever their length', () => {
    flood();
  });

  it('give the same answer after the memory was filled and cleared', () => {
    flood();
    const many = Array.from(
      { length: 1200 },
      (_, i) => `          "kſ${i}": 1\n`
    ).join('');
    const answer = (key: string) =>
      (
        run(
          workflow(
            'pull_request_target',
            checkoutSteps(many + `          ${key}: false\n`)
          )
        ).findings as Found[]
      )
        .filter(f => f.rule === 'checkout-credentials')
        .map(f => f.severity);
    expect(answer('perſist-credentials')).toEqual(['high']);
    expect(answer('Persist-Credentials')).toEqual([]);
  });

  it('count from zero again after the memory was cleared: two long keys used in turn are folded once each', () => {
    flood();
    const a = 'ſ'.repeat(100_000) + 'a';
    const b = 'ſ'.repeat(100_000) + 'b';
    const anchored = (name: string, key: string) =>
      checkoutSteps(
        `          ? &${name} ${JSON.stringify(key)}\n          : 1\n`
      );
    const again = (name: string) => checkoutSteps(`          *${name} : 1\n`);
    let steps = anchored('a', a) + anchored('b', b);
    for (let i = 0; i < 48; i++) steps += again('a') + again('b');
    const text = workflow('push', steps);
    const used = cpuMs(() => {
      expect(run(text).errors).toEqual([]);
    });
    expect(used).toBeLessThan(500);
  });
});

describe('a workflow env with many spellings of npm_config_ignore_scripts, read by many jobs', () => {
  it('is answered within two seconds of CPU time (6000 spellings, 6000 jobs of one step)', () => {
    // case variants of the letters, and `-` for `_`: npm reads every one of them as the same name
    const letters = 'ignorescripts';
    const spelling = (n: number) =>
      'npm_config_' +
      Array.from(letters, (c, i) => (n & (1 << i) ? c.toUpperCase() : c))
        .join('')
        .replace(/^(ignore)/i, m => m + (n & (1 << 13) ? '-' : '_'));
    const names = new Set<string>();
    for (let n = 0; names.size < 6000; n++) names.add(spelling(n));
    const env = [...names].map(k => `  ${k}: true\n`).join('');
    const jobs = Array.from(
      { length: 6000 },
      (_, i) =>
        `  j${i}:\n    runs-on: x\n    steps:\n      - run: npm install\n`
    ).join('');
    const text = `name: t\non: push\npermissions: {}\nenv:\n${env}jobs:\n${jobs}`;
    const used = cpuMs(() => {
      run(text);
    });
    expect(used).toBeLessThan(2000);
  });
});
