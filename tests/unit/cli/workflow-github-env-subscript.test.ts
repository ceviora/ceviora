// @vitest-environment node
/**
 * A `run` that names the file `$GITHUB_ENV` by the expression `github.env` also writes to it when it spells it
 * `github['env']` or `GITHUB['ENV']` (the expression is read in any case). Such a step is a step that may write
 * `$GITHUB_ENV`: `npm_config_ignore_scripts` in an env is not read after it, and a checkout that reads an env name is not
 * taken for safe (ADR-0028 section 2).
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

function audit(text: string, rule: string) {
  const dir = mkdtempSync(join(tmpdir(), 'cvr-ghenvsub-'));
  sandboxes.push(dir);
  const wf = join(dir, '.github/workflows');
  mkdirSync(wf, { recursive: true });
  writeFileSync(join(wf, 't.yml'), text);
  const found = auditDirectory(wf, { public: false }).findings as Found[];
  return found.filter(f => f.rule === rule).map(f => f.severity);
}

const FORMS = [
  '${{ github.env }}',
  "${{ github['env'] }}",
  '${{ github["env"] }}',
  "${{ GITHUB['ENV'] }}",
  "${{ github [ 'env' ] }}",
];

const installAfter = (write: string) => `on: push
permissions: {}
jobs:
  build:
    runs-on: ubuntu-latest
    env:
      npm_config_ignore_scripts: true
    steps:
      - run: echo npm_config_ignore_scripts=false >> "${write}"
      - run: npm install
`;

const checkoutAfter = (write: string) => `on: pull_request_target
permissions: {}
jobs:
  build:
    runs-on: ubuntu-latest
    env:
      R: main
    steps:
      - run: echo "R=\${{ github.event.pull_request.head.sha }}" >> "${write}"
      - uses: actions/checkout@${SHA}
        with:
          persist-credentials: false
          ref: \${{ env.R }}
      - run: make
`;

describe('github.env spelled with a subscript', () => {
  it('reads the env of npm_config_ignore_scripts as safe when nothing writes $GITHUB_ENV', () => {
    expect(
      audit(
        installAfter('/dev/null').replace('false', 'true'),
        'install-scripts'
      )
    ).toEqual([]);
  });

  it.each(FORMS)(
    'does not read the ignore-scripts env after a write through %s',
    write => {
      expect(audit(installAfter(write), 'install-scripts')).toEqual(['medium']);
    }
  );

  it.each(FORMS)(
    'does not take a checkout of an env name for safe after a write through %s',
    write => {
      const severities = audit(checkoutAfter(write), 'pwn-request');
      expect(severities).toHaveLength(1);
      expect(['medium', 'critical']).toContain(severities[0]);
    }
  );

  it('does not take another subscript for the file', () => {
    expect(
      audit(
        installAfter("${{ github['event'] }}").replace('false', 'true'),
        'install-scripts'
      )
    ).toEqual([]);
  });
});
