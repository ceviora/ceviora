// @vitest-environment node
/**
 * A property or subscript of a function result in an expression that reads `env` (`fromJSON(env.J).head.sha`) reads
 * inside an env value, which is not followed: the expression is at least unknown, never ok (ADR-0028 section 2).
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
function audit(on: string, steps: string) {
  const dir = mkdtempSync(join(tmpdir(), 'cvr-envres-'));
  sandboxes.push(dir);
  const wf = join(dir, '.github/workflows');
  mkdirSync(wf, { recursive: true });
  writeFileSync(
    join(wf, 't.yml'),
    `name: t\non: ${on}\npermissions: {}\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n${steps}`
  );
  const found = auditDirectory(wf, { public: false }).findings as Found[];
  return (rule: string) =>
    found.filter(f => f.rule === rule).map(f => f.severity);
}

const RANK = ['low', 'medium', 'high', 'critical'];
const atLeastMedium = (severities: string[]) =>
  severities.length > 0 &&
  severities.every(s => RANK.indexOf(s) >= RANK.indexOf('medium'));

const checkout = (ref: string) => `      - uses: actions/checkout@${SHA}
        env:
          J: \${{ toJSON(github.event.pull_request) }}
        with:
          ref: ${ref}
          persist-credentials: false
`;

describe('a member of a function result that reads env', () => {
  it('a checkout ref of fromJSON(env.J).head.sha is at least medium', () => {
    const found = audit(
      'pull_request_target',
      checkout('${{ fromJSON(env.J).head.sha }}')
    )('pwn-request');
    expect(atLeastMedium(found)).toBe(true);
  });

  it('a subscript of the result reads the same way', () => {
    const found = audit(
      'pull_request_target',
      checkout("${{ fromJSON(env.J)['head'].sha }}")
    )('pwn-request');
    expect(atLeastMedium(found)).toBe(true);
  });

  it('a run script that reads fromJSON(env.J).title is at least medium', () => {
    const steps = `      - env:
          J: \${{ toJSON(github.event.pull_request) }}
        run: echo "\${{ fromJSON(env.J).title }}"
`;
    const found = audit('pull_request_target', steps)('script-injection');
    expect(atLeastMedium(found)).toBe(true);
  });

  it('an env name without a member of a result stays as it was (ok)', () => {
    const steps = `      - env:
          J: main
        run: echo "\${{ env.J }}"
`;
    expect(audit('pull_request_target', steps)('script-injection')).toEqual([]);
  });
});
