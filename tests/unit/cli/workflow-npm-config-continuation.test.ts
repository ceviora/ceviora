// @vitest-environment node
/**
 * `npm config set ignore-scripts true` is read as stopping scripts only where the text has it as one command (the
 * tokens of a script ignore quotes and heredocs), and a flag cut short (`--no-ignore-script`) counts as naming the setting.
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
function installScripts(jobEnv: string, body: string) {
  const dir = mkdtempSync(join(tmpdir(), 'cvr-npmcont-'));
  sandboxes.push(dir);
  const wf = join(dir, '.github/workflows');
  mkdirSync(wf, { recursive: true });
  const run = body
    .split('\n')
    .map(l => `          ${l}`)
    .join('\n');
  writeFileSync(
    join(wf, 't.yml'),
    `name: t\non: push\npermissions: {}\njobs:\n  build:\n    runs-on: ubuntu-latest\n${jobEnv}    steps:\n      - run: |\n${run}\n`
  );
  const found = auditDirectory(wf, { public: false }).findings as Found[];
  return found.filter(f => f.rule === 'install-scripts').map(f => f.severity);
}

const TRUE_ENV = '    env:\n      npm_config_ignore_scripts: true\n';

describe('a command that the tokens see but the text does not have', () => {
  it('a line continuation inside a quoted string', () => {
    const body = "echo 'x; npm config set \\\nignore-scripts true; y'\nnpm ci";
    expect(installScripts('', body)).toEqual(['medium']);
  });

  it('a line continuation inside a quoted heredoc', () => {
    const body =
      "cat > f <<'E'\nnpm config set \\\nignore-scripts true\nE\nnpm ci";
    expect(installScripts('', body)).toEqual(['medium']);
  });
});

describe('a flag cut short names the setting', () => {
  it('after npm config set', () => {
    const body =
      'npm config set ignore-scripts true\nnpm ci --no-ignore-script';
    expect(installScripts('', body)).toEqual(['medium']);
  });

  it('after an env of true', () => {
    expect(installScripts(TRUE_ENV, 'npm ci --no-ignore-script')).toEqual([
      'medium',
    ]);
  });

  it('--ignore-scr=false', () => {
    const body =
      'npm config set ignore-scripts true\nnpm ci --ignore-scr=false';
    expect(installScripts('', body)).toEqual(['medium']);
  });
});
