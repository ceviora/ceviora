// @vitest-environment node
/**
 * A name that only looks like a safe input or variable never turns the finding off: the fold of an input name is the
 * runner's (one character at a time; `ı` and a character whose upper case is longer stay as they are), an npm
 * variable of an `env:` is read by its lower case only, and an unreadable spelling of the pnpm version may be the
 * version of package.json (ADR-0028 section 2).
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

function audit(
  on: string,
  steps: string,
  { rootEnv = '', pnpm = '' }: { rootEnv?: string; pnpm?: string } = {}
) {
  const dir = mkdtempSync(join(tmpdir(), 'cvr-fold-safe-'));
  sandboxes.push(dir);
  const wf = join(dir, '.github/workflows');
  mkdirSync(wf, { recursive: true });
  if (pnpm)
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ packageManager: pnpm })
    );
  writeFileSync(
    join(wf, 't.yml'),
    `name: t
on: ${on}
permissions: {}
${rootEnv}jobs:
  build:
    runs-on: ubuntu-latest
    steps:
${steps}`
  );
  const found = auditDirectory(wf, { public: false }).findings as {
    rule: string;
    severity: string;
  }[];
  return (rule: string) =>
    found.filter(f => f.rule === rule).map(f => f.severity);
}

describe('a look-alike of persist-credentials', () => {
  it.each([
    ['persist-credentials', []],
    ['PERSIST-CREDENTIALS', []],
    ['persıst-credentials', ['high']],
    ['persiﬆ-credentials', ['high']],
  ])('%s: false is %j in pull_request_target', (key, expected) => {
    expect(
      audit(
        'pull_request_target',
        `      - uses: actions/checkout@${SHA}\n        with:\n          ${key}: false\n`
      )('checkout-credentials')
    ).toEqual(expected);
  });
});

describe('a look-alike of the pnpm version', () => {
  const setup = (key: string, value: string) =>
    `      - uses: pnpm/action-setup@${SHA}\n        with:\n          ${key}: ${value}\n      - run: pnpm install\n`;

  it('versıon: 10 does not set the version (package.json pnpm@9 is reported)', () => {
    expect(
      audit('pull_request', setup('versıon', '10'), { pnpm: 'pnpm@9.0.0' })(
        'install-scripts'
      )
    ).toEqual(['medium']);
  });

  it('Version: 10 sets it (nothing is reported)', () => {
    expect(
      audit('pull_request', setup('Version', '10'), { pnpm: 'pnpm@9.0.0' })(
        'install-scripts'
      )
    ).toEqual([]);
  });
});

describe('the folds that stay', () => {
  it('ſcript, repoſitory and "run id" are still script, repository and run_id', () => {
    expect(
      audit(
        'issue_comment',
        `      - uses: actions/github-script@${SHA}\n        with:\n          ſcript: 'x("\${{ github.event.comment.body }}")'\n`
      )('script-injection')
    ).toEqual(['high']);
    expect(
      audit(
        'pull_request_target',
        `      - uses: actions/checkout@${SHA}\n        with:\n          repoſitory: \${{ github.event.pull_request.head.repo.full_name }}\n          persist-credentials: false\n`
      )('pwn-request')
    ).toEqual(['critical']);
    expect(
      audit(
        'workflow_run',
        `      - uses: actions/download-artifact@${SHA}\n        with:\n          "run id": 1\n      - run: bash ./x.sh\n`
      )('pwn-request')
    ).toEqual(['high']);
  });
});

describe('an env name that npm does not read as npm_config_ignore_scripts', () => {
  const NAMES = [
    'npm config ignore scripts',
    'npm_config ignore_scripts',
    'npm_config_ıgnore_scripts',
    'npm_config_ignore_ſcripts',
  ];
  const install = '      - run: npm install\n';

  it.each(NAMES)(
    '%s: true in the env of the workflow still reports npm install',
    name => {
      expect(
        audit('pull_request', install, {
          rootEnv: `env:\n  "${name}": true\n`,
        })('install-scripts')
      ).toEqual(['medium']);
    }
  );

  it.each(NAMES)(
    '%s: true in the env of the step still reports npm install',
    name => {
      expect(
        audit(
          'pull_request',
          `      - run: npm install\n        env:\n          "${name}": true\n`
        )('install-scripts')
      ).toEqual(['medium']);
    }
  );

  it('NPM_CONFIG_IGNORE_SCRIPTS: true (npm reads it by its lower case) turns the finding off', () => {
    expect(
      audit('pull_request', install, {
        rootEnv: 'env:\n  NPM_CONFIG_IGNORE_SCRIPTS: true\n',
      })('install-scripts')
    ).toEqual([]);
  });
});

describe('a pnpm version that cannot be read in one spelling', () => {
  const setup = (withBlock: string) =>
    `      - uses: pnpm/action-setup@${SHA}\n        with:\n${withBlock}      - run: pnpm install\n`;

  it.each([
    [
      'an expression',
      '          Version: 10\n          version: ${{ matrix.pnpm }}\n',
    ],
    ['an empty value', '          version:\n          Version: 10\n'],
  ])('with %s and Version: 10, package.json pnpm@9 is reported', (_, block) => {
    expect(
      audit('pull_request', setup(block), { pnpm: 'pnpm@9.0.0' })(
        'install-scripts'
      )
    ).toEqual(['medium']);
  });

  it('reports nothing when none can be read and there is no package.json', () => {
    expect(
      audit(
        'pull_request',
        setup('          Version:\n          version: ""\n')
      )('install-scripts')
    ).toEqual([]);
  });

  it('takes the lowest of the readable ones when all can be read', () => {
    expect(
      audit(
        'pull_request',
        setup('          Version: 10\n          version: 10\n'),
        {
          pnpm: 'pnpm@9.0.0',
        }
      )('install-scripts')
    ).toEqual([]);
  });
});
