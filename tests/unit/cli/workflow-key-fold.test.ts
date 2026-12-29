// @vitest-environment node
/**
 * A key that is a safe input only by the fold of `ſ` is another input to the runner (its dictionary does not fold `ſ` or
 * `ı`), and the default of the action is added after it and wins: a safe value is accepted only for a key that is the name
 * up to the case of ASCII letters. The fold of a long key costs one pass, and npm reads `npm_config_` names with `_` as `-`
 * (ADR-0028 section 2).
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

/** Writes `text` as the only workflow of a new directory (with `files` beside the workflows directory) and returns that directory. */
function writeWorkflow(text: string, files: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'cvr-keyfold-'));
  sandboxes.push(dir);
  const wf = join(dir, '.github/workflows');
  mkdirSync(wf, { recursive: true });
  writeFileSync(join(wf, 't.yml'), text);
  for (const [name, content] of Object.entries(files))
    writeFileSync(join(dir, name), content);
  return wf;
}

function audit(on: string, body: string, files: Record<string, string> = {}) {
  const wf = writeWorkflow(
    `name: t\non: ${on}\npermissions: {}\njobs:\n  build:\n    runs-on: ubuntu-latest\n${body}`,
    files
  );
  const found = auditDirectory(wf, { public: false }).findings as Found[];
  return (rule: string) =>
    found.filter(f => f.rule === rule).map(f => f.severity);
}

const checkout = (withBlock: string) =>
  `    steps:\n      - uses: actions/checkout@${SHA}\n        with:\n${withBlock}`;

describe('persist-credentials spelled with a fold the runner does not make', () => {
  it.each([
    'perſist-credentials',
    'persiſt-credentials',
    'PERſIST-CREDENTIALS',
  ])(
    '%s: false is not an input that was set (high in pull_request_target)',
    key => {
      expect(
        audit(
          'pull_request_target',
          checkout(`          ${key}: false\n`)
        )('checkout-credentials')
      ).toEqual(['high']);
    }
  );

  it('is low on push', () => {
    expect(
      audit(
        'push',
        checkout('          perſist-credentials: false\n')
      )('checkout-credentials')
    ).toEqual(['low']);
  });

  it('is no finding when the ASCII spelling is set too', () => {
    expect(
      audit(
        'pull_request_target',
        checkout(
          '          persist-credentials: false\n          perſist-credentials: false\n'
        )
      )('checkout-credentials')
    ).toEqual([]);
  });

  it.each([
    'persist-credentials',
    'Persist-Credentials',
    'PERSIST-CREDENTIALS',
  ])('%s: false is still read as set', key => {
    expect(
      audit(
        'pull_request_target',
        checkout(`          ${key}: false\n`)
      )('checkout-credentials')
    ).toEqual([]);
  });
});

describe('the version of pnpm/action-setup and the cache of setup-go', () => {
  const pnpm = (key: string) =>
    `    steps:\n      - uses: pnpm/action-setup@${SHA}\n        with:\n          ${key}: 10\n      - run: pnpm install\n`;
  const manifest = { 'package.json': '{"packageManager":"pnpm@9.0.0"}' };

  it('reads verſion as not set: the default is read from package.json', () => {
    const found = audit('push', pnpm('verſion'), manifest)('install-scripts');
    expect(found).toEqual(['medium']);
  });

  it.each(['version', 'VERSION', 'Version'])('reads %s as set', key => {
    expect(audit('push', pnpm(key), manifest)('install-scripts')).toEqual([]);
  });
});

/** CPU time of `fn` in ms (this thread only): it does not grow when other test files run at the same time. */
function cpuMs(fn: () => void) {
  const before = process.threadCpuUsage();
  fn();
  const used = process.threadCpuUsage(before);
  return (used.user + used.system) / 1000;
}

describe('the cost of a long key placed again and again by an alias', () => {
  const aliased = (big: string, place: (key: string) => string, n = 48) => {
    let steps = place(`? &k ${JSON.stringify(big)}\n          : 1`);
    for (let i = 1; i < n; i++) steps += place('*k : 1');
    return steps;
  };
  const checkoutWith = (entry: string) =>
    `      - uses: actions/checkout@${SHA}\n        with:\n          ${entry}\n`;
  const npmEnv = (entry: string) =>
    `      - run: npm install\n        env:\n          ${entry}\n`;

  it.each([
    ['ASCII', 'a'.repeat(900_000)],
    ['non-ASCII', ' ſ'.repeat(230_000)],
    ['with spaces', ' a'.repeat(450_000)],
  ])(
    'a %s key in the with: of 48 steps is folded within a second',
    (_, big) => {
      const used = cpuMs(() => {
        audit('push', '    steps:\n' + aliased(big, checkoutWith));
      });
      expect(used).toBeLessThan(1000);
    }
  );

  it('an npm_config_ key of underscores in the env of 48 steps is read within a second', () => {
    const big = 'npm_config_' + 'a_'.repeat(450_000);
    const used = cpuMs(() => {
      audit('push', '    steps:\n' + aliased(big, npmEnv));
    });
    expect(used).toBeLessThan(1000);
  });

  it('10 000 keys of the workflow env read by 10 000 jobs is answered within two seconds', () => {
    const env = Array.from({ length: 10_000 }, (_, i) => `  K${i}: 1\n`).join(
      ''
    );
    const jobs = Array.from(
      { length: 10_000 },
      (_, i) => `  j${i}: {runs-on: x, steps: []}\n`
    ).join('');
    const wf = writeWorkflow(
      `name: t\non: push\npermissions: {}\nenv:\n${env}jobs:\n${jobs}`
    );
    const used = cpuMs(() => {
      auditDirectory(wf, { public: false });
    });
    expect(used).toBeLessThan(2000);
  });
});

describe('the memory of folded keys', () => {
  /** Distinct long non-ASCII keys, in files of their own: more characters than the memory holds in all. */
  const flood = () => {
    for (let f = 0; f < 6; f++) {
      const keys = Array.from(
        { length: 9 },
        (_, i) => `          "${'ſ'.repeat(50_000)}${f}_${i}": 1\n`
      ).join('');
      audit('push', `    steps:\n      - run: x\n        env:\n${keys}`);
    }
  };

  it('gives the same answer after it was filled and cleared', () => {
    flood();
    const many = Array.from(
      { length: 1200 },
      (_, i) => `          "kſ${i}": 1\n`
    ).join('');
    expect(
      audit(
        'pull_request_target',
        checkout(many + '          perſist-credentials: false\n')
      )('checkout-credentials')
    ).toEqual(['high']);
    expect(
      audit(
        'pull_request_target',
        checkout(many + '          Persist-Credentials: false\n')
      )('checkout-credentials')
    ).toEqual([]);
  });

  it('counts from zero again after it was cleared: two long keys that are used in turn are folded once each', () => {
    flood();
    const a = 'ſ'.repeat(100_000) + 'a';
    const b = 'ſ'.repeat(100_000) + 'b';
    let steps = `      - uses: actions/checkout@${SHA}\n        with:\n          ? &a ${JSON.stringify(a)}\n          : 1\n      - uses: actions/checkout@${SHA}\n        with:\n          ? &b ${JSON.stringify(b)}\n          : 1\n`;
    for (let i = 0; i < 48; i++)
      steps += `      - uses: actions/checkout@${SHA}\n        with:\n          *a : 1\n      - uses: actions/checkout@${SHA}\n        with:\n          *b : 1\n`;
    const used = cpuMs(() => {
      audit('push', '    steps:\n' + steps);
    });
    expect(used).toBeLessThan(500);
  });
});

describe('the cache of setup-go', () => {
  const goCache = (key: string) =>
    `    steps:\n      - uses: actions/setup-go@${SHA}\n        with:\n          go-version: 1\n          ${key}: false\n`;

  it.each(['Cache', 'CACHE'])('reads %s: false as set (no finding)', key => {
    expect(
      audit('pull_request_target', goCache(key))('pr-target-cache')
    ).toEqual([]);
  });

  it.each(['cachе', 'cache '])(
    'does not read "%s: false" as set (the default of the action caches)',
    key => {
      expect(
        audit(
          'pull_request_target',
          goCache(JSON.stringify(key))
        )('pr-target-cache')
      ).toEqual(['medium']);
    }
  );
});

describe('the pnpm of a job with more than one pnpm/action-setup', () => {
  const manifest = { 'package.json': '{"packageManager":"pnpm@10.0.0"}' };
  const two = (first: string, second: string) =>
    `    steps:\n      - uses: pnpm/action-setup@${SHA}\n        with:\n          ${first}\n      - uses: pnpm/action-setup@${SHA}\n        with:\n          ${second}\n      - run: pnpm install\n`;

  it('is the lowest of the steps: a step that sets 10 and one that sets 8', () => {
    expect(
      audit(
        'push',
        two('version: 10', 'version: 8'),
        manifest
      )('install-scripts')
    ).toEqual(['medium']);
  });

  it('reads a step with a spelling that is not the input as the default of package.json', () => {
    expect(
      audit('push', two('verſion: 10', 'version: 8'), {
        'package.json': '{"packageManager":"pnpm@10.0.0"}',
      })('install-scripts')
    ).toEqual(['medium']);
  });

  it('is no finding when every step sets 10', () => {
    expect(
      audit(
        'push',
        two('version: 10', 'version: 10'),
        manifest
      )('install-scripts')
    ).toEqual([]);
  });
});

describe('npm_config_ignore_scripts spelled with - and _', () => {
  const run = (env: string) =>
    `    steps:\n      - run: npm install\n        env:\n${env}`;

  it('is not set when a later spelling with - is false', () => {
    expect(
      audit(
        'push',
        run(
          '          npm_config_ignore_scripts: true\n          npm_config_ignore-scripts: false\n'
        )
      )('install-scripts').length
    ).toBeGreaterThan(0);
  });

  it('is set when every spelling is true (and the name itself is one)', () => {
    expect(
      audit(
        'push',
        run(
          '          npm_config_ignore_scripts: true\n          NPM_CONFIG_IGNORE-SCRIPTS: 1\n'
        )
      )('install-scripts')
    ).toEqual([]);
  });
});

describe('npm_config_ignore_scripts in the workflow, the job and the step', () => {
  const scoped = (
    root: string,
    job: string,
    step: string,
    command = 'npm install'
  ) => {
    const block = (indent: string, entry: string) =>
      entry ? `${indent}env:\n${indent}  ${entry}\n` : '';
    return `name: t\non: push\npermissions: {}\n${block('', root)}jobs:\n  build:\n    runs-on: x\n${block('    ', job)}    steps:\n      - run: ${command}\n${block('        ', step)}`;
  };
  const findings = (text: string) => {
    const wf = writeWorkflow(text);
    return (auditDirectory(wf, { public: false }).findings as Found[])
      .filter(f => f.rule === 'install-scripts')
      .map(f => f.severity);
  };

  it.each([
    [
      'job _ true, step _ false',
      '',
      'npm_config_ignore_scripts: true',
      'npm_config_ignore_scripts: false',
    ],
    [
      'job _ true, step - false',
      '',
      'npm_config_ignore_scripts: true',
      'npm_config_ignore-scripts: false',
    ],
    [
      'workflow _ true, job - false',
      'npm_config_ignore_scripts: true',
      'npm_config_ignore-scripts: false',
      '',
    ],
    [
      'workflow _ true, step - false',
      'npm_config_ignore_scripts: true',
      '',
      'npm_config_ignore-scripts: false',
    ],
    [
      'job _ true, step upper case false',
      '',
      'npm_config_ignore_scripts: true',
      'NPM_CONFIG_IGNORE_SCRIPTS: false',
    ],
  ])('%s is an install with scripts', (_, root, job, step) => {
    expect(findings(scoped(root, job, step))).toEqual(['medium']);
  });

  it.each([
    [
      'job _ true, step _ true',
      '',
      'npm_config_ignore_scripts: true',
      'npm_config_ignore_scripts: true',
    ],
    [
      'job _ true, step - 1',
      '',
      'npm_config_ignore_scripts: true',
      'npm_config_ignore-scripts: 1',
    ],
    ['job _ true', '', 'npm_config_ignore_scripts: true', ''],
    [
      'workflow _ false, step _ true (the inner one wins)',
      'npm_config_ignore_scripts: false',
      '',
      'npm_config_ignore_scripts: true',
    ],
  ])('%s is no finding', (_, root, job, step) => {
    expect(findings(scoped(root, job, step))).toEqual([]);
  });

  it('does not take the spelling with - alone as the setting', () => {
    expect(findings(scoped('', '', 'npm_config_ignore-scripts: true'))).toEqual(
      ['medium']
    );
  });
});

describe('npm_config_ignore_scripts: many spellings in the workflow and the jobs', () => {
  const spellings = (n: number, indent: string, value = 'false') =>
    Array.from({ length: n }, (_, i) => {
      // the spelling of npm_config_ignore_scripts whose upper case letters are the bits of i
      let bit = 0;
      const name = 'npm_config_ignore_scripts'
        .split('')
        .map(c => (c === '_' ? c : (i >> bit++) & 1 ? c.toUpperCase() : c))
        .join('');
      return `${indent}${name}: ${value}\n`;
    }).join('');

  it.each([
    ['empty jobs', () => '{runs-on: x, steps: []}\n'],
    [
      'a spelling in each job',
      (i: number) =>
        `\n    runs-on: x\n    env:\n      ${i % 2 ? 'NPM_CONFIG_IGNORE_SCRIPTS' : 'npm_config_ignore_scripts'}: true\n    steps: []\n`,
    ],
  ])(
    '6000 spellings in the workflow env read by 6000 jobs (%s) is answered within two seconds',
    (_, job) => {
      const jobs = Array.from(
        { length: 6000 },
        (_, i) => `  j${i}: ${job(i)}`
      ).join('');
      const wf = writeWorkflow(
        `name: t\non: push\npermissions: {}\nenv:\n${spellings(6000, '  ')}jobs:\n${jobs}`
      );
      const used = cpuMs(() => {
        auditDirectory(wf, { public: false });
      });
      expect(used).toBeLessThan(2000);
    }
  );
});

describe('npm_config_ignore_scripts and a scope whose env is an expression', () => {
  const text = (root: string, job: string, step: string) =>
    `name: t\non: push\npermissions: {}\n${root}jobs:\n  build:\n    runs-on: x\n${job}    steps:\n      - run: npm install\n${step}`;
  const set = 'npm_config_ignore_scripts: true';
  const expr = '${{ fromJSON(vars.E) }}';
  const installs = (t: string) =>
    (auditDirectory(writeWorkflow(t), { public: false }).findings as Found[])
      .filter(f => f.rule === 'install-scripts')
      .map(f => f.severity);

  it.each([
    [
      'workflow true, job env an expression',
      text(`env:\n  ${set}\n`, `    env: ${expr}\n`, ''),
    ],
    [
      'workflow true, step env an expression',
      text(`env:\n  ${set}\n`, '', `        env: ${expr}\n`),
    ],
    [
      'job true, step env an expression',
      text('', `    env:\n      ${set}\n`, `        env: ${expr}\n`),
    ],
  ])('%s is an install with scripts', (_, t) => {
    expect(installs(t)).toEqual(['medium']);
  });

  it.each([
    ['env: ~ in the step', text(`env:\n  ${set}\n`, '', '        env: ~\n')],
    ['env: {} in the job', text(`env:\n  ${set}\n`, '    env: {}\n', '')],
  ])('%s leaves the outer setting in force', (_, t) => {
    expect(installs(t)).toEqual([]);
  });
});
