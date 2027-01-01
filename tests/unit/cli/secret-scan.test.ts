// @vitest-environment node
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { generateProjectToken } from '@/app/api/_lib/auth/project-token';
import { findingKey, validateFindings } from '../../../cli/lib/findings.mjs';
import {
  RULES,
  base62Checksum,
  placeholderReason,
} from '../../../cli/lib/secret-rules.mjs';
import {
  IGNORE_FILE,
  unquoteGitPath,
  mergeFindings,
  parseArgs,
  parseBaseline,
  parseIgnoreFile,
  runCli,
  scanHistory,
  newStats,
  scanLines,
  toIssueItems,
  toSarif,
} from '../../../cli/lib/secret-scan.mjs';

// CPU time of this thread in ms: a busy machine stretches it far less than the wall clock
const cpuMsSince = (start: NodeJS.CpuUsage) => {
  const used = process.threadCpuUsage(start);
  return (used.user + used.system) / 1000;
};

// Every secret here is assembled at run time from random bytes and split literals: no line of this file is itself a
// credential, so GitHub push protection and trivy have nothing to find (and the tests can tell value from fingerprint).
const B62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const DIGITS = '0123456789';
const UPPER_DIGITS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const BASE64 = `${B62}/+`;

function random(length: number, alphabet = B62): string {
  const bytes = randomBytes(length);
  return Array.from(bytes, b => alphabet[b % alphabet.length]).join('');
}
/**
 * A random value holds "fake" or "todo", or a run that reads as filler, about once in 10,000 draws. The scan drops as an
 * example a value that no checksum verifies (a token whose checksum verifies is kept whatever it holds): draw again, so
 * that a test fails for the code alone. A rule that took every value for an example would loop here: stop and say so.
 */
function notExample(draw: () => string): string {
  for (let i = 0; i < 100; i++) {
    const value = draw();
    if (!placeholderReason(value)) return value;
  }
  throw new Error('100 random values in a row read as examples');
}
function varied(length: number, alphabet = B62): string {
  return notExample(() => {
    for (;;) {
      const value = random(length, alphabet);
      if (/[A-Z]/.test(value) && /[a-z]/.test(value) && /\d/.test(value))
        return value;
    }
  });
}
const github = (kind = 'p') =>
  notExample(() => {
    const entropy = varied(30);
    return `gh${kind}_${entropy}${base62Checksum(entropy)}`;
  });
const npm = () =>
  notExample(() => {
    const entropy = varied(30);
    return ['npm', '_'].join('') + entropy + base62Checksum(entropy);
  });
const awsKeyId = (prefix = 'AK') =>
  `${prefix}IA${notExample(() => random(16, UPPER_DIGITS))}`;
const awsSecret = () => notExample(() => varied(40, BASE64));
const stripe = () => notExample(() => ['sk', 'live', varied(32)].join('_'));
const slack = (kind = 'b') =>
  notExample(
    () => `xox${kind}-${random(12, DIGITS)}-${random(13, DIGITS)}-${varied(24)}`
  );
const webhook = () =>
  notExample(
    () =>
      `https://hooks.${['slack', 'com'].join('.')}/services/T${random(9, UPPER_DIGITS)}/B${random(9, UPPER_DIGITS)}/${varied(24)}`
  );
const b64url = (value: object) =>
  Buffer.from(JSON.stringify(value)).toString('base64url');
// the whole token: the base64 of a random payload can spell "fake" too
const jwt = (claims = () => ({ sub: random(8), iat: 1 }) as object) =>
  notExample(
    () =>
      `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url(claims())}.${random(43)}`
  );
const BEGIN = ['-----BEGIN', 'PRIVATE KEY-----'];
const pemHeader = (kind = '') =>
  [BEGIN[0], kind, BEGIN[1]].filter(Boolean).join(' ');
const pemBody = (): string => notExample(() => random(64, BASE64));

const scan = (
  lines: string[],
  options: { path?: string; entropy?: boolean } = {}
) =>
  scanLines(lines, {
    path: options.path ?? 'src/config.ts',
    entropy: options.entropy ?? false,
  });
const idsOf = (lines: string[], options = {}) =>
  scan(lines, options).map(f => f.ruleId);

describe('rules: what matches and what does not', () => {
  it('GitHub tokens of every kind: a valid checksum is critical and verified', () => {
    for (const kind of ['p', 'o', 'u', 's', 'r']) {
      const found = scan([`GITHUB_TOKEN=${github(kind)}`]);
      expect(found.map(f => f.ruleId)).toEqual(['github-token']);
      expect(found[0]).toMatchObject({
        severity: 'critical',
        unverified: false,
      });
    }
  });

  it('a GitHub-shaped token with a wrong checksum is still reported: one severity lower, marked unverified', () => {
    const [good, bad] = notExample(() => {
      const token = github();
      const other = `${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`;
      return placeholderReason(other) ? 'fake' : `${token} ${other}`;
    }).split(' ');
    const [found] = scan([`token: ${bad}`]);
    expect(found).toMatchObject({
      ruleId: 'github-token',
      severity: 'high',
      unverified: true,
    });
    const lower = notExample(() => `ghp_${random(36).toLowerCase()}`);
    expect(scan([`token: ${lower}`])[0]).toMatchObject({
      severity: 'high',
      unverified: true,
    });
    // the verdict is part of the fingerprint: a fixture suppressed as unverified is found again with a real token
    expect(scan([`token: ${good}`])[0].fingerprint).not.toBe(found.fingerprint);
    // the shape still has to match
    expect(idsOf([`token: ghp_${random(20)}`])).toEqual([]);
  });

  it('shows unverified in every output format', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ceviora-secrets-'));
    try {
      const unverified = notExample(() => {
        const entropy = varied(30);
        const wrong =
          base62Checksum(entropy) === 'AAAAAA' ? 'BBBBBB' : 'AAAAAA';
        return `ghp_${entropy}${wrong}`;
      });
      writeFileSync(join(dir, 'a.env'), `T=${unverified}\nU=${github()}\n`);
      const out: Record<string, string> = {};
      for (const [name, argv] of Object.entries({
        text: ['--show-details'],
        summary: [],
        json: ['--show-details', '--format', 'json'],
        sarif: ['--format', 'sarif', '--out', join(dir, 'r.sarif')],
      })) {
        let text = '';
        await runCli(argv, {
          cwd: dir,
          stdout: (x: string) => (text += x),
          stderr: () => {},
        });
        out[name] =
          name === 'sarif' ? readFileSync(join(dir, 'r.sarif'), 'utf8') : text;
      }
      expect(out.text).toMatch(/\[high\] github-token \(unverified\)/);
      expect(out.text).toMatch(/\[critical\] github-token /);
      expect(out.summary).toContain('github-token (unverified): 1');
      expect(out.summary).toContain('github-token: 1');
      const items = JSON.parse(out.json);
      expect(items.map((i: { severity: string }) => i.severity).sort()).toEqual(
        ['critical', 'high']
      );
      expect(
        items.find((i: { severity: string }) => i.severity === 'high').body
      ).toContain('Checksum: not verified');
      const levels = JSON.parse(out.sarif).runs[0].results.map(
        (r: { properties: object }) => r.properties
      );
      expect(levels).toContainEqual({ checksum: 'unverified' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('GitHub fine-grained PAT by shape', () => {
    const pat = notExample(() =>
      ['github', 'pat', random(22), random(59)].join('_')
    );
    expect(idsOf([`export GH=${pat}`])).toEqual(['github-fine-grained-pat']);
    expect(idsOf([`export GH=github_pat_${random(10)}`])).toEqual([]);
  });

  it('npm tokens: valid checksum critical, wrong checksum high and unverified', () => {
    const [ok] = scan([`//registry.npmjs.org/:_authToken=${npm()}`]);
    expect(ok).toMatchObject({
      ruleId: 'npm-token',
      severity: 'critical',
      unverified: false,
    });
    const unverified = notExample(
      () => `${['npm', '_'].join('')}${varied(36)}`
    );
    const [bad] = scan([`//registry.npmjs.org/:_authToken=${unverified}`]);
    expect(bad).toMatchObject({
      ruleId: 'npm-token',
      severity: 'high',
      unverified: true,
    });
  });

  it('Ceviora project tokens, with the checksum of app/api/_lib/auth/project-token', () => {
    const { token } = generateProjectToken();
    const found = scan([`CEVIORA_TOKEN=${token}`]);
    expect(found.map(f => f.ruleId)).toEqual(['ceviora-project-token']);
    expect(found[0].unverified).toBe(false); // a token the implementation issued is verified
    for (let i = 0; i < 20; i++) {
      expect(idsOf([`CEVIORA_TOKEN=${generateProjectToken().token}`])).toEqual([
        'ceviora-project-token',
      ]);
    }
    const broken = `${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`;
    expect(idsOf([`CEVIORA_TOKEN=${broken}`])).toEqual([]);
    expect(idsOf(['CEVIORA_TOKEN=cvr_test_x'])).toEqual([]);
  });

  it('Slack tokens and webhook URLs', () => {
    for (const kind of ['b', 'a', 'p', 'r', 's'])
      expect(idsOf([`SLACK=${slack(kind)}`])).toEqual(['slack-token']);
    expect(idsOf([`url = "${webhook()}"`])).toEqual(['slack-webhook']);
    expect(idsOf(['SLACK=xoxb-not-a-real-token'])).toEqual([]);
    expect(idsOf(['curl https://hooks.slack.com/services/'])).toEqual([]);
  });

  it('AWS access key ids (AKIA and ASIA)', () => {
    expect(idsOf([`AWS_ACCESS_KEY_ID=${awsKeyId()}`])).toEqual([
      'aws-access-key-id',
    ]);
    expect(idsOf([`AWS_ACCESS_KEY_ID=${awsKeyId('AS')}`])).toEqual([
      'aws-access-key-id',
    ]);
    expect(idsOf(['AWS_ACCESS_KEY_ID=AKIA1234'])).toEqual([]);
  });

  it('AWS secret keys only when a key id is within 3 lines', () => {
    const near = [`id = "${awsKeyId()}"`, '', `secret = "${awsSecret()}"`];
    expect(idsOf(near).sort()).toEqual([
      'aws-access-key-id',
      'aws-secret-access-key',
    ]);
    const far = [
      `id = "${awsKeyId()}"`,
      '',
      '',
      '',
      '',
      `secret = "${awsSecret()}"`,
    ];
    expect(idsOf(far)).toEqual(['aws-access-key-id']);
    expect(idsOf([`secret = "${awsSecret()}"`])).toEqual([]);
    // a key id that is itself an example does not make its neighbour a secret
    expect(
      idsOf([
        `id = "${['AKIA', 'IOSFODNN7', 'EXAMPLE'].join('')}"`,
        `secret = "${awsSecret()}"`,
      ])
    ).toEqual([]);
  });

  it('private key blocks with a body, not documentation', () => {
    expect(idsOf([pemHeader(), pemBody(), pemBody()])).toEqual(['private-key']);
    expect(
      idsOf([pemHeader('RSA'), 'Proc-Type: 4,ENCRYPTED', '', pemBody()])
    ).toEqual(['private-key']);
    expect(idsOf([pemHeader('OPENSSH'), pemBody()])).toEqual(['private-key']);
    expect(idsOf([pemHeader(), '...'])).toEqual([]);
    expect(idsOf([`Put a "${pemHeader()}" block here`])).toEqual([]);
    expect(idsOf([pemHeader(), 'x'.repeat(64)])).toEqual([]);
  });

  it('GCP service account JSON, reported once (not also as a private key)', () => {
    const json = [
      '{',
      `  "type": "${['service', 'account'].join('_')}",`,
      `  "private_key": "${pemHeader()}\\n${pemBody()}\\n${pemBody()}\\n${BEGIN[0].replace('BEGIN', 'END')} PRIVATE KEY-----\\n",`,
      '}',
    ];
    expect(idsOf(json)).toEqual(['gcp-service-account-key']);
    expect(idsOf(json.filter(l => !l.includes('"type"')))).toEqual([
      'private-key',
    ]);
  });

  it('Stripe live keys, not test keys', () => {
    expect(idsOf([`STRIPE=${stripe()}`])).toEqual(['stripe-live-key']);
    expect(idsOf([`STRIPE=${['sk', 'test', varied(32)].join('_')}`])).toEqual(
      []
    );
  });

  it('JWTs whose header and payload are JSON, severity medium', () => {
    const found = scan([`Authorization: Bearer ${jwt()}`]);
    expect(found.map(f => f.ruleId)).toEqual(['jwt']);
    expect(mergeFindings(found)[0].severity).toBe('medium');
    const notJson = `eyJ${random(20)}.eyJ${random(20)}.${random(43)}`;
    expect(idsOf([`t = ${notJson}`])).toEqual([]);
  });

  it('high-entropy strings only with --entropy', () => {
    const line = `const apiSecret = "${varied(32)}";`;
    expect(idsOf([line])).toEqual([]);
    expect(idsOf([line], { entropy: true })).toEqual(['high-entropy-string']);
    expect(
      idsOf([`const name = "${'abc'.repeat(10)}";`], { entropy: true })
    ).toEqual([]);
    expect(
      idsOf([`integrity: "sha512-${varied(40)}"`], { entropy: true })
    ).toEqual([]);
    expect(
      idsOf([`const commitHash = "${varied(40)}";`], { entropy: true })
    ).toEqual([]);
    expect(idsOf([line], { entropy: true, path: 'pnpm-lock.yaml' })).toEqual(
      []
    );
  });

  it('every rule has revocation steps and a severity', () => {
    for (const rule of RULES) {
      expect(rule.revoke.length).toBeGreaterThan(0);
      expect(['critical', 'high', 'medium', 'low']).toContain(rule.severity);
    }
  });
});

describe('examples and fixtures are not reported', () => {
  it('knows the placeholders', () => {
    for (const value of [
      'AKIAIOSFODNN7EXAMPLE',
      'your-token-here',
      'xxxxxxxxxxxxxxxxxxxx',
      '<token>',
      '${GITHUB_TOKEN}',
      '{{ secrets.TOKEN }}',
      'changeme-changeme',
      'aaaaaaaaaaaaaaaaaaaa',
      'abababababababab',
      '1234567890abcdefghij',
    ]) {
      expect(placeholderReason(value), value).not.toBeNull();
    }
    // not random: a random value reads as an example about once in 10,000 draws
    expect(
      placeholderReason(
        ['q7Rk2Lm9', 'Xw4Tz8Bv', '3Nc6Hd1J', 'f5Gs0PyA'].join('')
      )
    ).toBeNull();
    expect(placeholderReason(varied(20), '<', '>')).toBe('angle brackets');
  });

  it('drops matches that are examples', () => {
    const entropy = varied(30);
    const valid = `ghp_${entropy}${base62Checksum(entropy)}`;
    const bad = `${valid.slice(0, -1)}${valid.endsWith('A') ? 'B' : 'A'}`;
    expect(idsOf([`Authorization: Bearer <${bad}>`])).toEqual([]);
    expect(idsOf([`token = "\${${bad}}"`])).toEqual([]);
    // a token whose checksum verifies is real, whatever words it contains and however it is wrapped
    const fakeWord = `fake${varied(26)}`;
    expect(idsOf([`t = ghp_${fakeWord}${base62Checksum(fakeWord)}`])).toEqual([
      'github-token',
    ]);
    expect(idsOf([`Authorization: Bearer <${valid}>`])).toEqual([
      'github-token',
    ]);
    expect(idsOf(['AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE'])).toEqual([]);
    expect(
      idsOf([
        `export SLACK=xoxb-${'x'.repeat(12)}-${'x'.repeat(13)}-${'x'.repeat(24)}`,
      ])
    ).toEqual([]);
    expect(idsOf([`export STRIPE=sk_live_${'x'.repeat(30)}`])).toEqual([]);
  });
});

describe('fingerprints', () => {
  it('does not depend on the value', () => {
    const [a] = scan([`GITHUB_TOKEN=${github()}`]);
    const [b] = scan([`GITHUB_TOKEN=${github()}`]);
    expect(a.fingerprint).toBe(b.fingerprint);
    const [c] = scan([`OTHER_TOKEN=${github()}`]);
    expect(c.fingerprint).not.toBe(a.fingerprint);
    const [d] = scan([`GITHUB_TOKEN=${github()}`], { path: 'other.ts' });
    expect(d.fingerprint).not.toBe(a.fingerprint);
  });

  it('is sha256(JSON [rule, path, masked line]) and survives a move to another line', () => {
    const [a] = scan([`GITHUB_TOKEN=${github()}`]);
    const sha = createHash('sha256')
      .update(
        JSON.stringify([
          'github-token',
          'src/config.ts',
          'GITHUB_TOKEN=***',
          false,
        ])
      )
      .digest('hex');
    expect(a.fingerprint).toBe(sha);
    const [moved] = scan(['', '', `GITHUB_TOKEN=${github()}`]);
    expect(moved.fingerprint).toBe(a.fingerprint);
    expect(moved.line).toBe(3);
  });

  it('masks every secret of the line, so the other one cannot leak into the hash input', () => {
    const second = awsKeyId();
    const found = scan([`a=${github()} b=${second}`]);
    expect(found).toHaveLength(2);
    expect(found[0].fingerprint).not.toBe(found[1].fingerprint); // different rules
    const masked = createHash('sha256')
      .update(
        JSON.stringify(['github-token', 'src/config.ts', 'a=*** b=***', false])
      )
      .digest('hex');
    expect(found.find(f => f.ruleId === 'github-token')?.fingerprint).toBe(
      masked
    );
  });

  it('keeps nothing of the secret or of the line in a finding', () => {
    const secret = varied(40, BASE64);
    const found = scan([
      `id=${awsKeyId()}`,
      `secret=${secret}`,
      pemHeader(),
      pemBody(),
    ]);
    expect(found.length).toBeGreaterThanOrEqual(3);
    for (const f of found) {
      expect(Object.keys(f).sort()).toEqual([
        'fingerprint',
        'line',
        'path',
        'ruleId',
        'severity',
        'unverified',
      ]);
      expect(f.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    }
  });
});

describe('suppression', () => {
  it('ceviora-credentials-ignore on the line, and -next-line on the line before', () => {
    const token = github();
    expect(idsOf([`t=${token} // ceviora-credentials-ignore`])).toEqual([]);
    expect(
      idsOf(['// ceviora-credentials-ignore-next-line', `t=${token}`])
    ).toEqual([]);
    expect(
      idsOf(['// ceviora-credentials-ignore-next-line', 'ok', `t=${token}`])
    ).toEqual(['github-token']);
    expect(idsOf([`t=${token}`])).toEqual(['github-token']);
  });

  it('.ceviora-credentials-ignore: globs and fingerprints', () => {
    const [f] = scan([`t=${github()}`], { path: 'docs/guide/a.md' });
    const ignore = parseIgnoreFile(
      [
        '# comment',
        '',
        'docs/**',
        '*.snap',
        '/root-only.txt',
        'fixtures/',
        f.fingerprint,
      ].join('\n')
    );
    expect(ignore.fingerprints.has(f.fingerprint)).toBe(true);
    expect(ignore.isIgnoredPath('docs/guide/a.md')).toBe(true);
    expect(ignore.isIgnoredPath('src/x/y.snap')).toBe(true);
    expect(ignore.isIgnoredPath('root-only.txt')).toBe(true);
    expect(ignore.isIgnoredPath('sub/root-only.txt')).toBe(false);
    expect(ignore.isIgnoredPath('a/fixtures/b.json')).toBe(true); // a pattern without a leading slash matches at any depth
    expect(ignore.isIgnoredPath('src/app.ts')).toBe(false);
  });
});

const baselineSet = (text: string) => parseBaseline(text).fingerprints;

describe('baseline', () => {
  const hex = 'ab'.repeat(32);
  const fp = `github-token:${hex}`;
  it('reads a JSON list, this tool json output, {fingerprints} and one per line', () => {
    expect([...baselineSet(JSON.stringify([hex]))]).toEqual([hex]);
    expect([
      ...baselineSet(JSON.stringify([{ source: 'secrets', key: fp }])),
    ]).toEqual([hex]);
    expect([...baselineSet(JSON.stringify({ fingerprints: [fp] }))]).toEqual([
      hex,
    ]);
    expect([...baselineSet(`# known\n${fp}\nnot a fingerprint\n`)]).toEqual([
      hex,
    ]);
    expect(() => parseBaseline('{"a":1}')).toThrow();
  });
});

describe('files, history and the command line', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0))
      rmSync(dir, { recursive: true, force: true });
  });
  const tempDir = () => {
    const dir = mkdtempSync(join(tmpdir(), 'ceviora-secrets-'));
    dirs.push(dir);
    return dir;
  };
  const git = (dir: string, ...args: string[]) =>
    execFileSync(
      'git',
      [
        '-C',
        dir,
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@example.test',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      {
        stdio: 'pipe',
      }
    );
  const gitRepo = () => {
    const dir = tempDir();
    git(dir, 'init', '-q');
    return dir;
  };
  async function run(argv: string[], cwd: string) {
    let out = '';
    let err = '';
    const code = await runCli(argv, {
      cwd,
      stdout: (s: string) => (out += s),
      stderr: (s: string) => (err += s),
    });
    return { code, out, err };
  }

  it('scans tracked files only when in git, and skips binary files', async () => {
    const dir = gitRepo();
    writeFileSync(join(dir, 'tracked.env'), `T=${github()}\n`);
    writeFileSync(join(dir, 'untracked.env'), `T=${github()}\n`);
    writeFileSync(join(dir, 'image.png'), `T=${github()}\n`);
    writeFileSync(
      join(dir, 'blob.dat'),
      Buffer.concat([Buffer.from(`T=${github()}\n`), Buffer.from([0, 1, 2])])
    );
    git(dir, 'add', 'tracked.env', 'image.png', 'blob.dat');
    const { code, out } = await run(
      ['--show-details', '--format', 'json'],
      dir
    );
    expect(code).toBe(1);
    const items = JSON.parse(out);
    expect(items).toHaveLength(1);
    expect(items[0].title).toContain('tracked.env');
  });

  it('walks a directory that is not a repository, without node_modules, .git and bundles', async () => {
    const dir = tempDir();
    for (const sub of ['node_modules/pkg', '.git/x', 'dist', 'src'])
      mkdirSync(join(dir, sub), { recursive: true });
    for (const file of [
      'node_modules/pkg/a.js',
      '.git/x/b',
      'dist/c.js',
      'src/app.min.js',
      'src/app.js.map',
      'src/real.ts',
    ]) {
      writeFileSync(join(dir, file), `T=${github()}\n`);
    }
    const { code, out } = await run(
      ['--show-details', '--format', 'json'],
      dir
    );
    expect(code).toBe(1);
    expect(JSON.parse(out).map((i: { title: string }) => i.title)).toEqual([
      expect.stringContaining('src/real.ts'),
    ]);
  });

  it('exit codes: 0 clean, 1 found, 2 could not scan', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'a.ts'), 'export const x = 1;\n');
    expect((await run([], dir)).code).toBe(0);
    writeFileSync(join(dir, 'a.ts'), `T=${github()}\n`);
    expect((await run([], dir)).code).toBe(1);
    expect((await run(['--path', 'missing'], dir)).code).toBe(2);
    expect((await run(['--format', 'xml'], dir)).code).toBe(2);
    expect((await run(['--bogus'], dir)).code).toBe(2);
    expect((await run(['--baseline', 'missing.json'], dir)).code).toBe(2);
    expect((await run(['--history'], dir)).code).toBe(2); // not a git repository
    expect(() => parseArgs(['--path'])).toThrow('needs a value');
  });

  it('applies .ceviora-credentials-ignore and --baseline', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'a.ts'), `T=${github()}\n`);
    writeFileSync(join(dir, 'b.ts'), `U=${github()}\n`);
    const first = JSON.parse(
      (await run(['--show-details', '--format', 'json'], dir)).out
    );
    expect(first).toHaveLength(2);
    writeFileSync(
      join(dir, 'baseline.json'),
      JSON.stringify(first.slice(0, 1).map((i: { key: string }) => i.key))
    );
    const afterBaseline = await run(
      ['--baseline', 'baseline.json', '--show-details', '--format', 'json'],
      dir
    );
    expect(JSON.parse(afterBaseline.out)).toHaveLength(1);
    writeFileSync(
      join(dir, '.ceviora-credentials-ignore'),
      `${first[1].key}\n`
    );
    expect((await run(['--baseline', 'baseline.json'], dir)).code).toBe(0);
    writeFileSync(join(dir, '.ceviora-credentials-ignore'), '*.ts\n');
    expect((await run([], dir)).code).toBe(0);
  });

  it('--history finds a secret that was removed later, once, and the working tree alone does not', async () => {
    const dir = gitRepo();
    const secret = github();
    writeFileSync(join(dir, 'config.env'), `GITHUB_TOKEN=${secret}\n`);
    git(dir, 'add', 'config.env');
    git(dir, 'commit', '-q', '-m', 'add');
    writeFileSync(join(dir, 'config.env'), 'GITHUB_TOKEN=\n');
    git(dir, 'commit', '-q', '-am', 'remove');
    expect((await run([], dir)).code).toBe(0);
    const { code, out } = await run(
      ['--history', '--show-details', '--format', 'json'],
      dir
    );
    expect(code).toBe(1);
    const items = JSON.parse(out);
    expect(items).toHaveLength(1);
    expect(items[0].body).toMatch(/in commit `[0-9a-f]{12}`/);
    expect(out).not.toContain(secret);
  });

  it('--history streams: a hunk of thousands of added lines is scanned with correct line numbers', async () => {
    const dir = gitRepo();
    const lines = Array.from({ length: 5000 }, (_, i) => `const v${i} = ${i};`);
    lines[4200] = `const token = "${github()}";`;
    writeFileSync(join(dir, 'big.ts'), `${lines.join('\n')}\n`);
    git(dir, 'add', 'big.ts');
    git(dir, 'commit', '-q', '-m', 'big');
    const found: { line: number }[] = [];
    await scanHistory(dir, {}, (items: { line: number }[]) =>
      found.push(...items)
    );
    expect(found.map(f => f.line)).toEqual([4201]);
  });

  it('--history honours .ceviora-credentials-ignore globs and skips deleted-file hunks', async () => {
    const dir = gitRepo();
    writeFileSync(join(dir, 'a.env'), `T=${github()}\n`);
    writeFileSync(join(dir, 'skip.env'), `T=${github()}\n`);
    git(dir, 'add', 'a.env', 'skip.env');
    git(dir, 'commit', '-q', '-m', 'add');
    git(dir, 'rm', '-q', 'a.env');
    git(dir, 'commit', '-q', '-m', 'rm');
    writeFileSync(join(dir, '.ceviora-credentials-ignore'), 'skip.env\n');
    const items = JSON.parse(
      (await run(['--history', '--show-details', '--format', 'json'], dir)).out
    );
    expect(items.map((i: { title: string }) => i.title)).toEqual([
      expect.stringContaining('a.env'),
    ]);
  });

  describe('no output format contains a secret value or a hash of it', () => {
    it('text, json and sarif, to stdout and to --out', async () => {
      const dir = gitRepo();
      const secrets = {
        github: github(),
        npm: npm(),
        ceviora: generateProjectToken().token,
        slack: slack(),
        webhook: webhook(),
        awsId: awsKeyId(),
        awsSecret: awsSecret(),
        stripe: stripe(),
        jwt: jwt(),
        entropy: varied(32),
        pemBody: pemBody(),
      };
      const files: Record<string, string[]> = {
        'a.env': [
          `GITHUB_TOKEN=${secrets.github}`,
          `NPM=${secrets.npm}`,
          `CEVIORA=${secrets.ceviora}`,
          `SLACK=${secrets.slack}`,
          `HOOK=${secrets.webhook}`,
          `AWS_ACCESS_KEY_ID=${secrets.awsId}`,
          `AWS_SECRET_ACCESS_KEY=${secrets.awsSecret}`,
          `STRIPE=${secrets.stripe}`,
          `JWT=${secrets.jwt}`,
          `apiSecret="${secrets.entropy}"`,
        ],
        'key.pem': [pemHeader('RSA'), secrets.pemBody, pemBody()],
      };
      for (const [name, lines] of Object.entries(files))
        writeFileSync(join(dir, name), `${lines.join('\n')}\n`);
      git(dir, 'add', 'a.env', 'key.pem');
      git(dir, 'commit', '-q', '-m', 'leak');

      const outputs: string[] = [];
      for (const format of ['text', 'json', 'sarif']) {
        for (const extra of [[], ['--show-details'], ['--public']]) {
          // sarif has the details: it needs --out and refuses --public
          if (format === 'sarif' && extra.includes('--public')) continue;
          const argv = ['--history', '--entropy', '--format', format, ...extra];
          if (format !== 'sarif') {
            const printed = await run(argv, dir);
            expect(printed.code).toBe(1);
            outputs.push(printed.out, printed.err);
          }
          const target = join(dir, `report.${format}`);
          expect((await run([...argv, '--out', target], dir)).code).toBe(1);
          outputs.push(readFileSync(target, 'utf8'));
        }
      }
      const all = outputs.join('\n');
      // not even the line a secret was on, masked
      for (const line of [
        'GITHUB_TOKEN=',
        'AWS_SECRET_ACCESS_KEY=',
        'apiSecret=',
        'STRIPE=',
      ]) {
        expect(all, line).not.toContain(line);
      }
      expect(all).toContain('github-token');
      for (const [name, value] of Object.entries(secrets)) {
        const body = value.slice(-20);
        expect(all, `${name} value`).not.toContain(value);
        expect(all, `${name} body`).not.toContain(body);
        for (const encoded of [
          createHash('sha256').update(value).digest('hex'),
          Buffer.from(value).toString('base64'),
        ]) {
          expect(all, `${name} hash`).not.toContain(encoded);
        }
      }
    });
  });

  it('json items have the shape of the issue sync, with the fingerprint as key', async () => {
    const dir = tempDir();
    writeFileSync(
      join(dir, 'a.env'),
      `GITHUB_TOKEN=${github()}\nSTRIPE=${stripe()}\n`
    );
    const items = JSON.parse(
      (await run(['--show-details', '--format', 'json'], dir)).out
    );
    expect(items).toHaveLength(2);
    for (const item of items) {
      expect(Object.keys(item).sort()).toEqual([
        'body',
        'key',
        'severity',
        'source',
        'title',
      ]);
      expect(item.source).toBe('secrets');
      expect(['critical', 'high', 'medium', 'low']).toContain(item.severity);
      expect(item.key).toMatch(/^[a-z-]+:[0-9a-f]{64}$/);
      expect(item.body).not.toMatch(/GITHUB_TOKEN|STRIPE/);
      expect(item.body).toMatch(/revoke|Revoke|Roll/);
      expect(item.body).toContain('does not make it safe');
    }
    expect(items[0].severity).toBe('critical'); // sorted by severity
  });

  it('sarif 2.1.0 has rules, locations and the fingerprint', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'a.env'), `\n\nGITHUB_TOKEN=${github()}\n`);
    const target = join(dir, 'r.sarif');
    expect((await run(['--format', 'sarif', '--out', target], dir)).code).toBe(
      1
    );
    const sarif = JSON.parse(readFileSync(target, 'utf8'));
    expect(sarif.version).toBe('2.1.0');
    const run0 = sarif.runs[0];
    expect(run0.tool.driver.rules.map((r: { id: string }) => r.id)).toContain(
      'github-token'
    );
    expect(run0.results).toHaveLength(1);
    expect(run0.results[0].locations[0].physicalLocation.region.startLine).toBe(
      3
    );
    expect(run0.results[0].partialFingerprints['ceviora/secret/v1']).toMatch(
      /^[0-9a-f]{64}$/
    );
    expect(toSarif([]).runs[0].results).toEqual([]);
    expect(toIssueItems([])).toEqual([]);
  });

  it('the bin runs and sets the exit code', () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'a.env'), `T=${github()}\n`);
    const bin = resolve('cli/bin/ceviora-credentials.mjs');
    const found = spawnSync(process.execPath, [bin, '--path', dir], {
      encoding: 'utf8',
    });
    expect(found.status).toBe(1);
    expect(found.stdout).toContain('github-token');
    const help = spawnSync(process.execPath, [bin, '--help'], {
      encoding: 'utf8',
    });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('--history');
  });

  it('without --show-details, text and json say only counts and rule ids (no path, line or fingerprint)', async () => {
    const dir = tempDir();
    writeFileSync(
      join(dir, 'secret-place.env'),
      `T=${github()}\nU=${github()}\nS=${stripe()}\n`
    );
    for (const argv of [
      [],
      ['--public'],
      ['--format', 'json'],
      ['--public', '--format', 'json'],
    ]) {
      const { code, out } = await run(argv, dir);
      expect(code).toBe(1);
      expect(out).not.toContain('secret-place');
      expect(out).not.toMatch(/[0-9a-f]{64}/);
      expect(out).not.toMatch(/\.env|:\d+\b/);
    }
    expect((await run([], dir)).out).toContain('github-token: 2');
    const items = JSON.parse((await run(['--format', 'json'], dir)).out);
    expect(items.map((i: { key: string }) => i.key).sort()).toEqual([
      'summary:github-token',
      'summary:stripe-live-key',
    ]);
    expect(
      items.find((i: { key: string }) => i.key.endsWith('github-token')).body
    ).toContain('**2**');
    expect((await run(['--public', '--show-details'], dir)).code).toBe(2);
    expect((await run(['--show-details'], dir)).out).toContain(
      'secret-place.env:1'
    );
  });
});

describe('issue keys', () => {
  const VALID = /^[A-Za-z0-9._:@/+=~-]{1,200}$/;
  it('stay valid for paths with Japanese, spaces and more than 100 characters, and stay unique', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ceviora-secrets-'));
    try {
      const names = [
        '日本語 の ファイル.env',
        'with space.env',
        `${'長い'.repeat(30)}.env`,
        `${'a'.repeat(120)}.env`,
        `${'a'.repeat(119)}b.env`,
      ];
      for (const name of names)
        writeFileSync(join(dir, name), `T=${github()}\n`);
      writeFileSync(join(dir, 'plain.env'), `T=${github()}\n`);
      let out = '';
      const code = await runCli(['--show-details', '--format', 'json'], {
        cwd: dir,
        stdout: (s: string) => (out += s),
        stderr: () => {},
      });
      expect(code).toBe(1);
      const keys: string[] = JSON.parse(out).map((i: { key: string }) => i.key);
      expect(keys).toHaveLength(names.length + 1);
      for (const key of keys) expect(key).toMatch(VALID);
      expect(new Set(keys).size).toBe(keys.length);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('H: incomplete scans and fingerprints that keep nothing', () => {
  it('H1: an unreadable file makes the run exit 2 and writes no json, even with findings', async () => {
    if (process.getuid?.() === 0) return; // root can read everything
    const dir = mkdtempSync(join(tmpdir(), 'ceviora-secrets-'));
    try {
      writeFileSync(join(dir, 'leak.env'), `T=${github()}\n`);
      writeFileSync(join(dir, 'locked.env'), 'x=1\n');
      chmodSync(join(dir, 'locked.env'), 0o000);
      const out = join(dir, 'report.json');
      let printed = '';
      const code = await runCli(
        ['--show-details', '--format', 'json', '--out', out],
        {
          cwd: dir,
          stdout: (x: string) => (printed += x),
          stderr: () => {},
        }
      );
      expect(code).toBe(2);
      expect(existsSync(out)).toBe(false);
      expect(printed).toBe('');
      let stdoutJson = '';
      expect(
        await runCli(['--format', 'json'], {
          cwd: dir,
          stdout: (x: string) => (stdoutJson += x),
          stderr: () => {},
        })
      ).toBe(2);
      expect(stdoutJson).toBe('');
    } finally {
      chmodSync(join(dir, 'locked.env'), 0o600);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('H1: a file over the size limit makes the run exit 2 and writes no json', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ceviora-secrets-'));
    try {
      writeFileSync(join(dir, 'leak.env'), `T=${github()}\n`);
      writeFileSync(join(dir, 'big.txt'), 'a'.repeat(1024 * 1024 + 1));
      const out = join(dir, 'report.json');
      const code = await runCli(['--format', 'json', '--out', out], {
        cwd: dir,
        stdout: () => {},
        stderr: () => {},
      });
      expect(code).toBe(2);
      expect(existsSync(out)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('H2: a one-line PEM block fingerprints the same whatever the body', () => {
    const line = (body: string) =>
      `"key": "${pemHeader()}\\n${body}\\n-----END PRIVATE KEY-----\\n"`;
    const a = scan([line(pemBody())]);
    const b = scan([line(pemBody())]);
    expect(a.length).toBeGreaterThan(0);
    expect(a.map(f => f.fingerprint)).toEqual(b.map(f => f.fingerprint));
  });

  it('H2: an undetected password on the line of a detected secret does not change the fingerprint', () => {
    const line = (password: string) =>
      `login(password="${password}", token=${github()})`;
    const a = scan([line(random(24))]);
    const b = scan([line(random(24))]);
    expect(a).toHaveLength(1);
    expect(a[0].fingerprint).toBe(b[0].fingerprint);
  });
});

describe('audit fixes', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0))
      rmSync(dir, { recursive: true, force: true });
  });
  const tempDir = () => {
    const dir = mkdtempSync(join(tmpdir(), 'ceviora-secrets-'));
    dirs.push(dir);
    return dir;
  };
  const gitIn = (dir: string, ...args: string[]) =>
    execFileSync(
      'git',
      [
        '-C',
        dir,
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@example.test',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { stdio: 'pipe', encoding: 'utf8' }
    );
  const repo = () => {
    const dir = tempDir();
    gitIn(dir, 'init', '-q', '-b', 'main');
    return dir;
  };
  async function run(argv: string[], cwd: string) {
    let out = '';
    let err = '';
    const code = await runCli(argv, {
      cwd,
      stdout: (x: string) => (out += x),
      stderr: (x: string) => (err += x),
    });
    return { code, out, err };
  }
  const details = ['--show-details', '--format', 'json'];
  const titles = (out: string): string[] =>
    JSON.parse(out).map((i: { title: string }) => i.title);
  // commits a file holding a token, then removes it: only the history has it
  function leakThenRemove(dir: string, file: string, text = `T=${github()}\n`) {
    mkdirSync(join(dir, file, '..'), { recursive: true });
    writeFileSync(join(dir, file), text);
    gitIn(dir, 'add', '.');
    gitIn(dir, 'commit', '-q', '-m', 'leak');
    gitIn(dir, 'rm', '-q', file);
    gitIn(dir, 'commit', '-q', '-m', 'remove');
  }

  describe('git', () => {
    it('M3: a directory is walked only when git says it is not a repository; other git failures exit 2', async () => {
      const dir = tempDir();
      writeFileSync(join(dir, 'a.env'), `T=${github()}\n`);
      expect((await run([], dir)).code).toBe(1); // not a repository: walked
      const path = process.env.PATH;
      process.env.PATH = join(dir, 'nowhere');
      try {
        const result = await run([], dir); // git cannot run: not "not a git repository"
        expect(result.code).toBe(2);
        expect(result.err).toContain('git failed');
      } finally {
        process.env.PATH = path;
      }
    });

    it('M7: --history refuses a shallow clone (exit 2); the full repository is accepted', async () => {
      const src = repo();
      writeFileSync(join(src, 'a.txt'), 'one\n');
      gitIn(src, 'add', '.');
      gitIn(src, 'commit', '-q', '-m', 'one');
      writeFileSync(join(src, 'a.txt'), 'two\n');
      gitIn(src, 'commit', '-q', '-am', 'two');
      const dst = join(tempDir(), 'clone');
      execFileSync(
        'git',
        ['clone', '-q', '--depth', '1', `file://${src}`, dst],
        {
          stdio: 'pipe',
        }
      );
      const shallow = await run(['--history'], dst);
      expect(shallow.code).toBe(2);
      expect(shallow.err).toContain('shallow');
      expect((await run(['--history'], src)).code).toBe(0);
    });

    it('M8: a fake gpg.program is not executed by --history', async () => {
      const dir = repo();
      const id = randomBytes(4).toString('hex');
      const marker = join(dir, '..', `marker-${id}`);
      const program = join(dir, '..', `gpg-${id}.sh`);
      writeFileSync(
        program,
        `#!/bin/sh\ntouch "${marker}"\ncat >/dev/null\necho >&2\necho '[GNUPG:] SIG_CREATED D 1 8 00 1 1 ABC' >&2\necho '-----BEGIN PGP SIGNATURE-----'\necho\necho 'AAAA'\necho '-----END PGP SIGNATURE-----'\n`,
        { mode: 0o755 }
      );
      gitIn(dir, 'config', 'gpg.program', program);
      gitIn(dir, 'config', 'log.showSignature', 'true');
      writeFileSync(join(dir, 'a.env'), `T=${github()}\n`);
      gitIn(dir, 'add', '.');
      gitIn(dir, 'commit', '-q', '-S', '-m', 'signed');
      rmSync(marker, { force: true });
      // the control: git itself runs the program when asked to show signatures
      gitIn(dir, 'log', '--show-signature', '-1');
      expect(existsSync(marker)).toBe(true);
      rmSync(marker, { force: true });
      const result = await run(['--history', ...details], dir);
      expect(result.code).toBe(1);
      expect(existsSync(marker)).toBe(false);
      rmSync(program, { force: true });
    });

    it('M8: finds a secret in history although .gitattributes marks every file -diff', async () => {
      const dir = repo();
      writeFileSync(join(dir, '.gitattributes'), '* -diff\n');
      gitIn(dir, 'add', '.');
      leakThenRemove(dir, 'a.env');
      expect(titles((await run(['--history', ...details], dir)).out)).toEqual([
        expect.stringContaining('a.env'),
      ]);
    });

    it('M8: a path with spaces keeps its name (git adds a TAB after it)', async () => {
      const dir = repo();
      leakThenRemove(dir, 'my config.env');
      expect(titles((await run(['--history', ...details], dir)).out)).toEqual([
        'GitHub token committed in my config.env',
      ]);
    });

    it('M8: a secret that exists only in a merge commit is found', async () => {
      const dir = repo();
      writeFileSync(join(dir, 'c.txt'), 'base\n');
      gitIn(dir, 'add', '.');
      gitIn(dir, 'commit', '-q', '-m', 'base');
      gitIn(dir, 'checkout', '-q', '-b', 'feature');
      writeFileSync(join(dir, 'c.txt'), 'feature\n');
      gitIn(dir, 'commit', '-q', '-am', 'feature');
      gitIn(dir, 'checkout', '-q', 'main');
      writeFileSync(join(dir, 'c.txt'), 'main\n');
      gitIn(dir, 'commit', '-q', '-am', 'main');
      expect(() => gitIn(dir, 'merge', '--no-edit', 'feature')).toThrow(); // conflict
      writeFileSync(join(dir, 'c.txt'), `T=${github()}\n`);
      gitIn(dir, 'add', 'c.txt');
      gitIn(dir, 'commit', '-q', '-m', 'merge');
      gitIn(dir, 'rm', '-q', 'c.txt');
      gitIn(dir, 'commit', '-q', '-m', 'remove');
      expect(titles((await run(['--history', ...details], dir)).out)).toEqual([
        expect.stringContaining('c.txt'),
      ]);
    });

    it('M8: --path sub scans and reports paths relative to sub', async () => {
      const dir = repo();
      mkdirSync(join(dir, 'sub'));
      writeFileSync(join(dir, 'sub', 'keep.txt'), 'keep\n');
      leakThenRemove(dir, 'sub/a.env');
      leakThenRemove(dir, 'other/o.env');
      const sub = await run(['--path', 'sub', '--history', ...details], dir);
      expect(titles(sub.out)).toEqual(['GitHub token committed in a.env']);
    });

    it('M8: diff.noprefix=true in the config does not change the paths', async () => {
      const dir = repo();
      gitIn(dir, 'config', 'diff.noprefix', 'true');
      leakThenRemove(dir, 'b/x.env');
      expect(titles((await run(['--history', ...details], dir)).out)).toEqual([
        'GitHub token committed in b/x.env',
      ]);
    });

    it('a binary in the history is not scanned (a NUL skips the file), is counted, and is not an incomplete scan', async () => {
      const dir = repo();
      writeFileSync(
        join(dir, 'blob.dat'),
        Buffer.concat([
          Buffer.from(`${pemHeader()}\n${pemBody()}\n`),
          Buffer.from([0, 1, 2]),
          Buffer.from(`\n${pemHeader()}\n${pemBody()}\n`),
        ])
      );
      gitIn(dir, 'add', '.');
      gitIn(dir, 'commit', '-q', '-m', 'binary');
      const stats = newStats();
      const found: unknown[] = [];
      await scanHistory(dir, { stats }, (items: unknown[]) =>
        found.push(...items)
      );
      expect(found).toEqual([]);
      expect(stats.skippedBinaryHistory).toBe(1);
      expect((await run(['--history'], dir)).code).toBe(0);
      // a text file that .gitattributes hides with -diff has no NUL: still scanned
      writeFileSync(join(dir, '.gitattributes'), '* -diff\n');
      writeFileSync(join(dir, 'hidden.txt'), `${pemHeader()}\n${pemBody()}\n`);
      gitIn(dir, 'add', '.');
      gitIn(dir, 'commit', '-q', '-m', 'hidden');
      expect(titles((await run(['--history', ...details], dir)).out)).toEqual([
        expect.stringContaining('hidden.txt'),
      ]);
    });

    it('unquoteGitPath reverses git C-style quoting', () => {
      expect(unquoteGitPath('"a\\tb"')).toBe('a\tb');
      expect(unquoteGitPath('"say \\"hi\\"\\\\"')).toBe('say "hi"\\');
      expect(unquoteGitPath('"\\346\\227\\245\\346\\234\\254"')).toBe('日本');
      expect(unquoteGitPath('plain name')).toBe('plain name');
    });

    it('CRO-9 / CRO-10: --path may be a symlink to a directory; tracked bundles are skipped like in a walk', async () => {
      const dir = repo();
      writeFileSync(join(dir, 'app.min.js'), `T=${github()}\n`);
      writeFileSync(join(dir, 'real.env'), `T=${github()}\n`);
      gitIn(dir, 'add', '.');
      expect(titles((await run(details, dir)).out)).toEqual([
        expect.stringContaining('real.env'),
      ]);
      const link = join(tempDir(), 'link');
      symlinkSync(dir, link);
      expect((await run(['--path', link], '/')).code).toBe(1);
    });
  });

  describe('lines and rules', () => {
    it('M5: a token after the first 20,000 characters, and one across a window edge, are found', () => {
      const token = github();
      const filler = 'x = 1; '.repeat(4000); // 28,000 characters
      expect(idsOf([`${filler}t = ${token}`])).toEqual(['github-token']);
      for (const offset of [19_900, 19_980, 19_990, 19_999, 20_000, 39_700]) {
        const line = `${' '.repeat(offset)}t=${token}`;
        expect(idsOf([line]), `offset ${offset}`).toEqual(['github-token']);
      }
      // one finding, not one per window
      expect(
        scan([`${' '.repeat(19_900)}t=${token}${' '.repeat(500)}`])
      ).toHaveLength(1);
    });

    it('M5: the fingerprint of a long line does not depend on the windows', () => {
      const a = scan([`${' '.repeat(30_000)}t=${github()}`]);
      const b = scan([`${' '.repeat(30_000)}t=${github()}`]);
      expect(a[0].fingerprint).toBe(b[0].fingerprint);
    });

    it('M9: merging keeps the more severe reading; unverified only when all are', () => {
      const base = {
        ruleId: 'github-token',
        path: 'a',
        line: 1,
        fingerprint: 'f'.repeat(64),
      };
      const [merged] = mergeFindings([
        { ...base, severity: 'high', unverified: true },
        { ...base, line: 2, severity: 'critical', unverified: false },
      ]);
      expect(merged).toMatchObject({ severity: 'critical', unverified: false });
      const [allUnverified] = mergeFindings([
        { ...base, severity: 'high', unverified: true },
        { ...base, line: 2, severity: 'high', unverified: true },
      ]);
      expect(allUnverified).toMatchObject({
        severity: 'high',
        unverified: true,
      });
    });

    it('M10: a PEM split by string concatenation, quotes or an array is still found', () => {
      const body = pemBody();
      const concat = [
        `const key = '${pemHeader()}\\n' +`,
        `  '${body}\\n' +`,
        `  '-----END PRIVATE KEY-----';`,
      ];
      expect(scan(concat).map(f => [f.ruleId, f.unverified])).toEqual([
        ['private-key', false],
      ]);
      const array = [`const lines = [`, `  "${pemHeader()}",`, `  "${body}",`];
      expect(scan(array).map(f => f.ruleId)).toEqual(['private-key']);
      // a header whose body cannot be seen is reported, as unverified (fail closed)
      const bare = scan([
        'key = (',
        `    ${pemHeader()}`,
        '    # the body is built elsewhere',
      ]);
      expect(bare.map(f => [f.ruleId, f.unverified, f.severity])).toEqual([
        ['private-key', true, 'high'],
      ]);
      // documentation is still not reported
      expect(idsOf([pemHeader(), '...'])).toEqual([]);
      expect(idsOf([`See "${pemHeader()}" in the docs`])).toEqual([]);
    });

    it('SEC-12: Slack app-level and rotating tokens', () => {
      const slackTail = (prefix: string) =>
        notExample(
          () =>
            `${prefix}-${random(12, DIGITS)}-${random(10, DIGITS)}-${varied(24)}`
        );
      for (const prefix of ['xapp-1', 'xoxe.xoxp-1', 'xoxe-1', 'xoxe.xoxb-1'])
        expect(idsOf([`SLACK=${slackTail(prefix)}`]), prefix).toEqual([
          'slack-token',
        ]);
    });
  });

  describe('suppression', () => {
    it('M6: the ignore file name is not matched by the *-secret* ignore rule', () => {
      expect(IGNORE_FILE).toBe('.ceviora-credentials-ignore');
      expect(IGNORE_FILE).not.toMatch(/-secret/);
    });

    it('M11a: warns about a glob that matches everything, and about many suppressions', async () => {
      const dir = tempDir();
      writeFileSync(join(dir, 'a.txt'), 'nothing\n');
      writeFileSync(join(dir, IGNORE_FILE), '**\n');
      expect((await run([], dir)).err).toContain('suppresses every file');
      const lots = Array.from({ length: 60 }, (_, i) =>
        `h${i}`.padEnd(64, '0')
      ).join('\n');
      writeFileSync(join(dir, IGNORE_FILE), `${lots}\n`);
      expect((await run([], dir)).err).toContain('suppressed by');
    });

    it('SEC-8: a glob made of many ** is linear, and too many or too long globs are refused', () => {
      const evil = parseIgnoreFile(
        `a/${'**/'.repeat(40)}b\n${'*a'.repeat(100)}b\n`
      );
      const path = `a/${'x/'.repeat(300)}c`;
      const start = process.threadCpuUsage();
      expect(evil.isIgnoredPath(path)).toBe(false);
      expect(cpuMsSince(start)).toBeLessThan(500);
      const long = parseIgnoreFile(`${'a'.repeat(300)}\n`);
      expect(long.globs).toHaveLength(0);
      expect(long.warnings[0]).toContain('was not used');
      const many = parseIgnoreFile(
        Array.from({ length: 1001 }, (_, i) => `g${i}`).join('\n')
      );
      expect(many.globs).toHaveLength(1000);
      expect(many.warnings).toHaveLength(1);
    });

    it('SEC-10: a baseline that is not JSON fails with a fixed message that quotes nothing', () => {
      expect(() => parseBaseline('{"a": "not-json-token-xyz')).toThrow(
        /^the baseline is not valid JSON$/
      );
    });

    it('CRO-8: entries of a baseline that are not fingerprints are counted and warned about', async () => {
      expect(
        parseBaseline(`${'a'.repeat(64)}\nnot-a-fingerprint\n`).invalid
      ).toBe(1);
      const dir = tempDir();
      writeFileSync(join(dir, 'a.txt'), 'nothing\n');
      writeFileSync(join(dir, 'b.json'), JSON.stringify(['nope', 'also-nope']));
      const result = await run(['--baseline', 'b.json'], dir);
      expect(result.err).toContain('2 baseline entries are not a fingerprint');
    });
  });

  describe('arguments and keys', () => {
    it('M4: --public cannot be combined with sarif, and sarif needs --out', () => {
      expect(() =>
        parseArgs(['--public', '--format', 'sarif', '--out', 'x'])
      ).toThrow('--public');
      expect(() => parseArgs(['--format', 'sarif'])).toThrow('--out');
      expect(parseArgs(['--format', 'sarif', '--out', 'x']).format).toBe(
        'sarif'
      );
    });

    it('json (counts and details) passes validateFindings for the secrets source', async () => {
      const dir = tempDir();
      writeFileSync(
        join(dir, '日本語 の file.env'),
        `T=${github()}\nS=${stripe()}\n`
      );
      writeFileSync(join(dir, `${'long'.repeat(40)}.env`), `T=${github()}\n`);
      for (const argv of [['--format', 'json'], details]) {
        const items = JSON.parse((await run(argv, dir)).out);
        expect(items.length).toBeGreaterThan(0);
        expect(validateFindings(items, 'secrets')).toHaveLength(items.length);
      }
    });

    it('CRO-12: findingKey: plain parts joined, otherwise cleaned, cut and hashed', () => {
      const VALID = /^[A-Za-z0-9._:@/+=~-]{1,200}$/;
      expect(findingKey(['github-token', 'ab12'])).toBe('github-token:ab12');
      const odd = findingKey(['x', '日本語 file']);
      expect(odd).toMatch(VALID);
      expect(odd).toMatch(/~[0-9a-f]{16}$/);
      expect(findingKey(['x', '日本語'])).not.toBe(findingKey(['x', '中文字']));
      const long = findingKey(['a'.repeat(300)]);
      expect(long).toHaveLength(200);
      expect(long).toMatch(/~[0-9a-f]{16}$/);
      expect(findingKey(['a'.repeat(300)])).not.toBe(
        findingKey(['a'.repeat(299), 'b'])
      );
    });
  });
});

describe('re-audit fixes', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0))
      rmSync(dir, { recursive: true, force: true });
  });
  const tempDir = () => {
    const dir = mkdtempSync(join(tmpdir(), 'ceviora-secrets-'));
    dirs.push(dir);
    return dir;
  };
  const gitIn = (dir: string, ...args: string[]) =>
    execFileSync(
      'git',
      [
        '-C',
        dir,
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@example.test',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { stdio: 'pipe', encoding: 'utf8' }
    );
  const repo = () => {
    const dir = tempDir();
    gitIn(dir, 'init', '-q', '-b', 'main');
    return dir;
  };
  async function run(argv: string[], cwd: string) {
    let out = '';
    let err = '';
    const code = await runCli(argv, {
      cwd,
      stdout: (x: string) => (out += x),
      stderr: (x: string) => (err += x),
    });
    return { code, out, err };
  }
  const details = ['--show-details', '--format', 'json'];
  const titles = (out: string): string[] =>
    JSON.parse(out).map((i: { title: string }) => i.title);
  function commitThenRemove(
    dir: string,
    file: string,
    content: string | Buffer
  ) {
    writeFileSync(join(dir, file), content);
    gitIn(dir, 'add', '.');
    gitIn(dir, 'commit', '-q', '-m', 'add');
    gitIn(dir, 'rm', '-q', file);
    gitIn(dir, 'commit', '-q', '-m', 'remove');
  }

  it('PTL-2: a text file with a NUL after its first 8,000 bytes is not binary: its secret is found in history', async () => {
    const dir = repo();
    const filler = `${'x = 1;\n'.repeat(1500)}`; // ~10,500 bytes
    commitThenRemove(
      dir,
      'notes.txt',
      Buffer.concat([
        Buffer.from(`T=${github()}\n${filler}`),
        Buffer.from([0]),
        Buffer.from('\ntail\n'),
      ])
    );
    expect(titles((await run(['--history', ...details], dir)).out)).toEqual([
      expect.stringContaining('notes.txt'),
    ]);
  });

  it('PTL-3a: history lines are split on \\n only: CR line ends and a \\r inside a line hide nothing', async () => {
    const dir = repo();
    commitThenRemove(
      dir,
      'mac.txt',
      `first line\rsecond line\rT=${github()}\rend\r`
    );
    commitThenRemove(dir, 'mid.txt', `abc\rdef T=${github()}\n`);
    expect(
      titles((await run(['--history', ...details], dir)).out).sort()
    ).toEqual([
      expect.stringContaining('mac.txt'),
      expect.stringContaining('mid.txt'),
    ]);
  });

  it('PTL-3b: a JWT that crosses a window edge is found', () => {
    const token = jwt(() => ({ sub: random(8), pad: random(420) }));
    expect(token.length).toBeGreaterThan(600);
    for (const offset of [19_000, 19_700, 19_800, 19_950, 31_500, 31_700]) {
      const line = `${' '.repeat(offset)}t = ${token}`;
      expect(idsOf([line]), `offset ${offset}`).toEqual(['jwt']);
    }
  });

  it('PTL-4: an incomplete run removes the report an earlier run left in --out, and says so', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'leak.env'), `T=${github()}\n`);
    writeFileSync(join(dir, 'big.txt'), 'a'.repeat(1024 * 1024 + 1));
    const out = join(dir, 'report.json');
    writeFileSync(out, '[]\n'); // a stale "all clear"
    const result = await run(['--format', 'json', '--out', out], dir);
    expect(result.code).toBe(2);
    expect(existsSync(out)).toBe(false);
    expect(result.err).toContain('removed the earlier report');
    // the same when the scan fails outright
    writeFileSync(out, '[]\n');
    const failed = await run(
      ['--history', '--format', 'json', '--out', out],
      dir
    );
    expect(failed.code).toBe(2);
    expect(existsSync(out)).toBe(false);
  });

  it('the guidance names ceviora-credentials-ignore, and no old name is left in the sources', () => {
    const sources = ['cli/lib/secret-scan.mjs', 'cli/lib/secret-rules.mjs'];
    for (const file of sources) {
      expect(readFileSync(resolve(file), 'utf8'), file).not.toMatch(
        /ceviora-secrets-ignore/
      );
    }
  });
});
