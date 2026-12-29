// @vitest-environment node
/**
 * The workflow's own `env:` is a layer like the job's and the step's: one that is an expression sets nothing that can be
 * read, whatever an inner scope sets (ADR-0028 section 2).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { auditDirectory } from '../../../cli/lib/workflow-audit.mjs';

const sandboxes: string[] = [];
afterAll(() => {
  for (const d of sandboxes) rmSync(d, { recursive: true, force: true });
});

type Found = { rule: string; severity: string };
function installScripts({
  rootEnv = '',
  jobEnv = '',
  stepEnv = '',
}: {
  rootEnv?: string;
  jobEnv?: string;
  stepEnv?: string;
}) {
  const dir = mkdtempSync(join(tmpdir(), 'cvr-npmroot-'));
  sandboxes.push(dir);
  const wf = join(dir, '.github/workflows');
  mkdirSync(wf, { recursive: true });
  writeFileSync(
    join(wf, 't.yml'),
    `name: t\non: push\npermissions: {}\n${rootEnv}jobs:\n  build:\n    runs-on: ubuntu-latest\n${jobEnv}    steps:\n      - run: npm install\n${stepEnv}`
  );
  const found = auditDirectory(wf, { public: false }).findings as Found[];
  return found.filter(f => f.rule === 'install-scripts').map(f => f.severity);
}

const EXPR = 'env: ${{ fromJSON(vars.E) }}\n';
const TRUE = 'npm_config_ignore_scripts: true';

describe('a workflow env that is an expression', () => {
  it('is not undone by a job env that sets the variable to true', () => {
    expect(
      installScripts({ rootEnv: EXPR, jobEnv: `    env:\n      ${TRUE}\n` })
    ).toEqual(['medium']);
  });

  it('is not undone by a step env that sets the variable to true', () => {
    expect(
      installScripts({
        rootEnv: EXPR,
        stepEnv: `        env:\n          ${TRUE}\n`,
      })
    ).toEqual(['medium']);
  });

  it('a workflow env that is not set at all (null or empty) reports nothing extra', () => {
    for (const rootEnv of ['env: ~\n', 'env: {}\n', 'env:\n'])
      expect(
        installScripts({ rootEnv, jobEnv: `    env:\n      ${TRUE}\n` })
      ).toEqual([]);
  });

  it('a workflow env mapping that sets the variable to true is read', () => {
    expect(installScripts({ rootEnv: `env:\n  ${TRUE}\n` })).toEqual([]);
  });
});
