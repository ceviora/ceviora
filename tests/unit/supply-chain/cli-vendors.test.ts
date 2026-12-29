// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { Socket } from 'node:net';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  HINTS_VERSION,
  VENDOR_HINTS,
  collectSignals,
  extractUses,
  inferVendors,
  main,
  parseArgs,
} from '../../../cli/lib/vendor-hints.mjs';

const LIB = resolve('cli/lib/vendor-hints.mjs');
const BIN = resolve('cli/bin/ceviora-vendors.mjs');
const dirs: string[] = [];

function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'cv-vendors-'));
  dirs.push(dir);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  return dir;
}

async function run(argv: string[]) {
  let out = '';
  let err = '';
  const code = await main(argv, {
    out: s => (out += s),
    err: s => (err += s),
  });
  return { code, out, err };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const PROJECT = {
  'package.json': JSON.stringify({
    dependencies: {
      next: '16.0.0',
      '@vercel/analytics': '^1.0.0',
      stripe: '^17',
    },
    devDependencies: { '@sentry/node': '^9', wrangler: '^4' },
  }),
  'vercel.json': '{}',
  'netlify.toml': '',
  '.github/workflows/ci.yml': [
    'jobs:',
    '  build:',
    '    steps:',
    '      - uses: actions/checkout@v4',
    '      - uses: aws-actions/configure-aws-credentials@v4 # comment',
    '      - uses: ./local-action',
    '      - uses: docker://alpine:3',
    '      - name: x',
    '        uses: "slackapi/slack-github-action@v2"',
  ].join('\n'),
};

describe('vendor hints', () => {
  it('finds candidates from dependencies, config files and workflow actions', () => {
    const dir = repo(PROJECT);
    const found = inferVendors(collectSignals(dir));
    const bySlug = Object.fromEntries(found.map(c => [c.slug, c.evidence]));
    expect(Object.keys(bySlug).sort()).toEqual(
      [
        'aws',
        'cloudflare',
        'github',
        'netlify',
        'sentry',
        'slack',
        'stripe',
        'vercel',
      ].sort()
    );
    expect(bySlug['vercel']).toEqual([
      { kind: 'dependency', value: '@vercel/analytics' },
      { kind: 'file', value: 'vercel.json' },
    ]);
    expect(bySlug['netlify']).toEqual([
      { kind: 'file', value: 'netlify.toml' },
    ]);
    expect(bySlug['github']).toContainEqual({
      kind: 'action',
      value: 'actions/checkout',
    });
    expect(bySlug['aws']).toEqual([
      { kind: 'action', value: 'aws-actions/configure-aws-credentials' },
    ]);
    expect(bySlug['slack']).toEqual([
      { kind: 'action', value: 'slackapi/slack-github-action' },
    ]);
  });

  it('does not match a lookalike package or a local action', () => {
    const dir = repo({
      'package.json': JSON.stringify({
        dependencies: {
          'stripe-mock-server': '1',
          '@vercelish/x': '1',
          vercel2: '1',
        },
      }),
      '.github/workflows/a.yaml':
        '- uses: ./stripe/\n- uses: notactions/checkout@v1\n',
    });
    // only the workflows directory itself is a (GitHub) signal: no dependency and no action matched
    expect(inferVendors(collectSignals(dir))).toEqual([
      {
        slug: 'github',
        displayName: 'GitHub',
        evidence: [{ kind: 'file', value: '.github/workflows' }],
      },
    ]);
  });

  it('extractUses reads owner/repo without the ref and skips local and docker refs', () => {
    expect(
      extractUses(
        [
          '- uses: Actions/Checkout@abc',
          'uses: ./x',
          'uses: docker://a',
          '# uses: a/b',
        ].join('\n')
      )
    ).toEqual(['actions/checkout']);
  });

  it('tolerates an empty directory, a broken package.json and an oversized or symlinked file', () => {
    const empty = repo({});
    expect(inferVendors(collectSignals(empty))).toEqual([]);
    const broken = repo({ 'package.json': '{ not json', 'vercel.json': '{}' });
    expect(inferVendors(collectSignals(broken)).map(c => c.slug)).toEqual([
      'vercel',
    ]);
    const big = repo({ 'package.json': ' '.repeat(1_100_000) });
    expect(collectSignals(big).dependencies).toEqual([]);
    const linked = repo({});
    const secret = repo({
      'x.json': JSON.stringify({ dependencies: { stripe: '1' } }),
    });
    symlinkSync(join(secret, 'x.json'), join(linked, 'package.json'));
    expect(collectSignals(linked).dependencies).toEqual([]);
  });

  it('the table has unique slugs and a version', () => {
    const slugs = VENDOR_HINTS.map(h => h.slug);
    expect(new Set(slugs).size).toBe(slugs.length);
    expect(HINTS_VERSION).toMatch(/^\d{4}-\d{2}-\d{2}\.\d+$/);
  });
});

describe('ceviora-vendors command', () => {
  it('prints text with the table version', async () => {
    const dir = repo(PROJECT);
    const { code, out } = await run(['--dir', dir]);
    expect(code).toBe(0);
    expect(out).toContain(`table ${HINTS_VERSION}`);
    expect(out).toContain('Vercel (vercel)');
    expect(out).toContain('  - dependency: @vercel/analytics');
    expect(out).toContain('/dashboard/vendors');
  });

  it('prints json', async () => {
    const dir = repo(PROJECT);
    const { code, out } = await run(['--dir', dir, '--format', 'json']);
    expect(code).toBe(0);
    const parsed = JSON.parse(out);
    expect(parsed.version).toBe(HINTS_VERSION);
    expect(parsed.candidates.map((c: { slug: string }) => c.slug)).toContain(
      'stripe'
    );
  });

  it('says so when there is nothing, and exits 0', async () => {
    const { code, out } = await run(['--dir', repo({})]);
    expect(code).toBe(0);
    expect(out).toContain('No vendor candidates found.');
  });

  it('wrong usage is exit 2', async () => {
    for (const argv of [['--nope'], ['--format', 'xml'], ['--dir']]) {
      const { code, err } = await run(argv);
      expect(code).toBe(2);
      expect(err).toContain('Usage:');
    }
    expect(parseArgs(['--help']).options?.help).toBe(true);
  });

  it('strips control and bidi characters from what it prints (no workflow command, no escape sequence)', async () => {
    const nl = String.fromCharCode(10);
    const esc = String.fromCharCode(27);
    const bidi = String.fromCharCode(0x202e);
    const dir = repo({
      'package.json': JSON.stringify({
        dependencies: {
          [`@vercel/${nl}::error::x`]: '1',
          [`@sentry/${esc}[2J${bidi}`]: '1',
          ['@aws-sdk/' + 'a'.repeat(500)]: '1',
        },
      }),
    });
    const { out } = await run(['--dir', dir]);
    expect(out).not.toContain(esc);
    expect(out).not.toContain(bidi);
    expect(out.split(nl).filter(l => l.trimStart().startsWith('::'))).toEqual(
      []
    );
    expect(out.split(nl).every(l => l.length < 220)).toBe(true);
    expect(out).toContain('@vercel/ ::error::x');
  });

  it('--dir that is missing or not a directory is exit 2', async () => {
    const file = repo({ 'package.json': '{}' });
    for (const dir of [join(file, 'nope'), join(file, 'package.json')]) {
      const { code, err, out } = await run(['--dir', dir]);
      expect(code).toBe(2);
      expect(err).toContain('not a directory');
      expect(out).toBe('');
    }
  });

  it('does not follow a symlinked workflows directory', () => {
    const outside = repo({ 'ci.yml': '- uses: stripe/stripe-action@v1' });
    const dir = repo({});
    mkdirSync(join(dir, '.github'));
    symlinkSync(outside, join(dir, '.github', 'workflows'));
    expect(collectSignals(dir).uses).toEqual([]);
  });

  it('marks weak hints in the text and the json', async () => {
    const dir = repo({ 'app.json': '{}', Procfile: '', 'heroku.yml': '' });
    const heroku = inferVendors(collectSignals(dir)).find(
      c => c.slug === 'heroku'
    );
    expect(heroku?.evidence).toEqual([
      { kind: 'file', value: 'Procfile', weak: true },
      { kind: 'file', value: 'heroku.yml' },
      { kind: 'file', value: 'app.json', weak: true },
    ]);
    const weakOnly = repo({ 'app.yaml': '' });
    const { out } = await run(['--dir', weakOnly]);
    expect(out).toContain('(google-cloud) - weak hints only');
    expect(out).toContain('file: app.yaml (weak hint)');
  });

  it('never touches the network', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('network'));
    const connectSpy = vi
      .spyOn(Socket.prototype, 'connect')
      .mockImplementation(() => {
        throw new Error('network');
      });
    const { code } = await run(['--dir', repo(PROJECT)]);
    expect(code).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(connectSpy).not.toHaveBeenCalled();
  });

  it('imports only fs and path (no network module, no dependency)', () => {
    const source = readFileSync(LIB, 'utf8');
    const imports = [...source.matchAll(/^import .* from '([^']+)'/gm)].map(
      m => m[1]
    );
    expect(imports.sort()).toEqual([
      './unsafe-chars.mjs',
      'node:fs',
      'node:path',
    ]);
    expect(source).not.toMatch(
      /\bfetch\s*\(|node:(https?|net|dns|tls|http2)\b/
    );
  });

  it('runs as a script', () => {
    const dir = repo(PROJECT);
    const result = spawnSync(
      process.execPath,
      [BIN, '--dir', dir, '--format', 'json'],
      {
        encoding: 'utf8',
      }
    );
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).candidates.length).toBeGreaterThan(0);
  });
});
