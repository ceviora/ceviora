// @vitest-environment node
/**
 * The limit on the names a value reads (50) is counted per value: `ref` and `repository` that read 40 names each (80 in
 * all) are inside it, though the two are traced together; one value that reads the 80 names is not (ADR-0028 section 2).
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

const names = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, i) => `V${from + i}`);
/** One expression per two names: `${{ format('{0}{1}', env.V0, env.V1) }}` */
const pairs = (list: string[]) =>
  Array.from(
    { length: list.length / 2 },
    (_, i) =>
      `\${{ format('{0}{1}', env.${list[2 * i]}, env.${list[2 * i + 1]}) }}`
  ).join('');

function pwnRequests(ref: string, repository: string) {
  const dir = mkdtempSync(join(tmpdir(), 'cvr-name-limit-'));
  sandboxes.push(dir);
  const wf = join(dir, '.github/workflows');
  mkdirSync(wf, { recursive: true });
  const env = names(0, 80)
    .map(n => `      ${n}: main`)
    .join('\n');
  writeFileSync(
    join(wf, 't.yml'),
    `name: t
on: pull_request_target
permissions: {}
jobs:
  build:
    runs-on: ubuntu-latest
    env:
${env}
    steps:
      - uses: actions/checkout@${SHA}
        with:
          ref: ${JSON.stringify(ref)}
          repository: ${JSON.stringify(repository)}
          persist-credentials: false
`
  );
  return auditDirectory(wf, { public: false })
    .findings.filter((f: { rule: string }) => f.rule === 'pwn-request')
    .map((f: { severity: string }) => f.severity);
}

describe('the limit on the names a value reads', () => {
  it('is counted per value: 40 names in ref and 40 in repository are fine', () => {
    expect(pwnRequests(pairs(names(0, 40)), pairs(names(40, 80)))).toEqual([]);
  });

  it('is reached by one value that reads the same 80 names (the two joined)', () => {
    expect(pwnRequests(pairs(names(0, 80)), '')).toEqual(['medium']);
  });

  it('is reached by one value of 51 names, the other of none', () => {
    expect(
      pwnRequests(
        `\${{ ${names(0, 51)
          .map(n => `env.${n}`)
          .join(' ')} }}`,
        'x/y'
      )
    ).toEqual(['medium']);
  });

  it('is not reached by 50 names in one value', () => {
    expect(
      pwnRequests(
        `\${{ ${names(0, 50)
          .map(n => `env.${n}`)
          .join(' ')} }}`,
        'x/y'
      )
    ).toEqual([]);
  });
});
