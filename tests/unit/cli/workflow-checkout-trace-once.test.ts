// @vitest-environment node
/**
 * The values of a checkout (`ref` and `repository`) are traced in one pass: a name they both read is resolved once
 * through the env of the step, and the work does not grow with the number of values (ADR-0028 section 2).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { auditDirectory } from '../../../cli/lib/workflow-audit.mjs';
import { checkWorkflow } from '../../../cli/lib/workflow-rules.mjs';

const SHA = 'a'.repeat(40);
const sandboxes: string[] = [];
afterAll(() => {
  for (const d of sandboxes) rmSync(d, { recursive: true, force: true });
});

const N = 50;
const name = (p: string, i: number) => `${p}${i.toString(36)}`;
const reads = (p: string) =>
  Array.from({ length: N }, (_, i) => `env.${name(p, i)}`).join(' ');

/** A workflow as plain data whose step env counts how often each value is read. */
function countedReads(values: { ref: string; repository?: string }) {
  const reading = new Map<string, number>();
  const env: Record<string, string> = {};
  for (let i = 0; i < N; i++) {
    const key = name('s', i);
    Object.defineProperty(env, key, {
      enumerable: true,
      get() {
        reading.set(key, (reading.get(key) ?? 0) + 1);
        return 'main';
      },
    });
  }
  const findings = checkWorkflow({
    file: '.github/workflows/t.yml',
    data: {
      on: 'pull_request_target',
      permissions: {},
      jobs: {
        b: {
          'runs-on': 'x',
          steps: [
            {
              uses: `actions/checkout@${SHA}`,
              env,
              with: { ...values, 'persist-credentials': false },
            },
          ],
        },
      },
    },
    loc: () => 1,
    options: {},
  });
  return { reading, findings };
}

describe('one pass over the values of a checkout', () => {
  it('resolves each env name of the step once when ref and repository read the same names', () => {
    const { reading, findings } = countedReads({
      ref: `\${{ ${reads('s')} }}`,
      repository: `\${{ ${reads('s')} }}`,
    });
    expect(findings.filter(f => f.rule === 'pwn-request')).toEqual([]);
    expect(reading.size).toBe(N);
    // the secrets check of the step reads every value once, the trace once more (twice with one pass per value: 3)
    expect(Math.max(...reading.values())).toBe(2);
  });

  it('reports the worse of the two values, whichever holds it', () => {
    const head = '${{ github.event.pull_request.head.sha }}';
    for (const values of [
      { ref: head, repository: '${{ env.A }}' },
      { ref: '${{ env.A }}', repository: head },
    ]) {
      const { findings } = countedReads(values);
      expect(
        findings.filter(f => f.rule === 'pwn-request').map(f => f.severity)
      ).toEqual(['critical']);
    }
  });

  it('keeps 2500 steps that read 50 names each in two values within 5 seconds of CPU time', () => {
    const jobEnv = Array.from(
      { length: N },
      (_, i) => `      ${name('j', i)}: m`
    ).join('\n');
    const stepEnv = `{${Array.from({ length: N }, (_, i) => `${name('s', i)}: "\${{ ${reads('j')} }}"`).join(', ')}}`;
    const read = `"\${{ ${reads('s')} }}"`;
    let steps = '';
    for (let g = 0; g < 50; g++) {
      steps += `      - &s${g} {uses: actions/checkout@${SHA}, env: ${stepEnv}, with: {ref: ${read}, repository: ${read}, persist-credentials: false}}\n`;
      for (let k = 0; k < 49; k++) steps += `      - *s${g}\n`;
    }
    const dir = mkdtempSync(join(tmpdir(), 'cvr-trace-once-'));
    sandboxes.push(dir);
    const wf = join(dir, '.github/workflows');
    mkdirSync(wf, { recursive: true });
    writeFileSync(
      join(wf, 't.yml'),
      `on: pull_request_target\npermissions: {}\njobs:\n  b:\n    runs-on: x\n    env:\n${jobEnv}\n    steps:\n${steps}`
    );
    // CPU time of this thread: it does not grow when other test files run at the same time
    const before = process.threadCpuUsage();
    const result = auditDirectory(wf, { public: false });
    const used = process.threadCpuUsage(before);
    expect(result.errors).toEqual([]);
    expect((used.user + used.system) / 1000).toBeLessThan(5000);
  });
});
