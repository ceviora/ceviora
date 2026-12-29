// @vitest-environment node
/**
 * A step that may write `$GITHUB_ENV` is found by the name of the file in any case (`$env:github_env`, `%github_env%`) and
 * by the expression `github.env`, for the settings of npm and for the trace of a checkout (ADR-0028 section 2).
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
function audit(on: string, jobEnv: string, steps: string) {
  const dir = mkdtempSync(join(tmpdir(), 'cvr-ghenvsp-'));
  sandboxes.push(dir);
  const wf = join(dir, '.github/workflows');
  mkdirSync(wf, { recursive: true });
  writeFileSync(
    join(wf, 't.yml'),
    `name: t\non: ${on}\npermissions: {}\njobs:\n  build:\n    runs-on: ubuntu-latest\n${jobEnv}    steps:\n${steps}`
  );
  const found = auditDirectory(wf, { public: false }).findings as Found[];
  return (rule: string) =>
    found.filter(f => f.rule === rule).map(f => f.severity);
}

const IGNORE = '    env:\n      npm_config_ignore_scripts: true\n';
const WRITES = [
  ['pwsh $env:github_env', 'Add-Content $env:github_env "x=1"'],
  ['cmd %github_env%', 'echo x=1 >> %github_env%'],
  ['the expression github.env', 'echo x=1 >> ${{ github.env }}'],
  ['the expression with spaces', 'echo x=1 >> ${{ github . env }}'],
  ['upper case', 'echo x=1 >> "$GITHUB_ENV"'],
] as const;

describe('a step that writes the file of the environment, then npm install', () => {
  it.each(WRITES)(
    '%s: the env that turns scripts off is not read',
    (_, cmd) => {
      const steps = `      - run: ${JSON.stringify(cmd)}\n      - run: npm install\n`;
      expect(audit('push', IGNORE, steps)('install-scripts')).toEqual([
        'medium',
      ]);
    }
  );

  it('github.environment is not the file (still read)', () => {
    const steps = `      - run: echo \${{ github.environment }}\n      - run: npm install\n`;
    expect(audit('push', IGNORE, steps)('install-scripts')).toEqual([]);
  });
});

describe('the same writes before a checkout of a name that env holds', () => {
  const jobEnv = '    env:\n      R: main\n';
  const steps = (cmd: string) => `      - run: ${JSON.stringify(cmd)}
      - uses: actions/checkout@${SHA}
        with:
          ref: \${{ env.R }}
          persist-credentials: false
`;
  it('reads env.R as ok when nothing wrote it', () => {
    expect(
      audit('pull_request_target', jobEnv, steps('echo hi'))('pwn-request')
    ).toEqual([]);
  });

  it.each(WRITES)('%s: env.R is at least unknown', (_, cmd) => {
    const found = audit(
      'pull_request_target',
      jobEnv,
      steps(cmd)
    )('pwn-request');
    expect(found.length).toBeGreaterThan(0);
  });
});
