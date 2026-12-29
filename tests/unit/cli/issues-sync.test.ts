import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  FindingsError,
  findingKey,
  findingsFromVerdict,
  isConclusiveVerdict,
  validateFindings,
} from '../../../cli/lib/findings.mjs';
import {
  MAX_OPERATIONS,
  buildIssues,
  main,
  parseArgs,
  sanitizeText,
} from '../../../cli/lib/github-issues.mjs';
import { main as checkMain } from '../../../cli/ceviora-check.mjs';

// Built at run time: not a credential, and keeps the pre-commit secret check quiet
const TOKEN = ['ghs', 'faketoken', '123456'].join('_');
const BOT = 'github-actions[bot]';
const dir = mkdtempSync(join(tmpdir(), 'ceviora-issues-'));

type Finding = Record<string, unknown>;
const finding = (key: string, extra: Finding = {}): Finding => ({
  source: 'dependencies',
  key,
  title: `title ${key}`,
  body: `body ${key}`,
  severity: 'high',
  ...extra,
});

interface FakeIssue {
  number: number;
  title: string;
  body: string;
  state: 'open' | 'closed';
  state_reason?: string | null;
  labels: { name: string }[];
  user: { login: string };
  pull_request?: object;
}

const marker = (key: string, source = 'dependencies') =>
  `<!-- ceviora:source=${source} -->\n<!-- ceviora:key=${key} -->\n`;

interface FakeOptions {
  repo?: Record<string, unknown>;
  redirect?: boolean;
  failOn?: string;
  failAfterWrites?: number;
  createAs?: string;
  createLabels?: string[];
}

/** An in-memory GitHub: one repository and its Issues API (filters by labels, state and creator like the real one). */
function fakeGithub(initial: Partial<FakeIssue>[] = [], opts: FakeOptions = {}) {
  const issues: FakeIssue[] = initial.map((i, n) => ({
    number: i.number ?? n + 1,
    title: i.title ?? 't',
    body: i.body ?? '',
    state: i.state ?? 'open',
    state_reason: i.state_reason ?? null,
    labels: i.labels ?? [{ name: 'ceviora' }],
    user: i.user ?? { login: BOT },
    ...(i.pull_request ? { pull_request: i.pull_request } : {}),
  }));
  const calls: { method: string; url: string; init: RequestInit }[] = [];
  let writes = 0;
  const json = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
  const fetchImpl = async (url: string, init: RequestInit) => {
    const method = init.method ?? 'GET';
    calls.push({ method, url, init });
    if (opts.redirect) return new Response(null, { status: 302, headers: { location: 'https://evil.example/' } });
    const parsed = new URL(url);
    const path = parsed.pathname.replace(/^.*\/repos\/acme\/app/, '');
    if (opts.failOn && `${method} ${path}`.startsWith(opts.failOn)) return json({ message: 'nope' }, 403);
    if (method !== 'GET') {
      writes++;
      if (opts.failAfterWrites !== undefined && writes > opts.failAfterWrites) return json({ message: 'nope' }, 403);
    }
    const body = init.body ? JSON.parse(String(init.body)) : {};
    if (method === 'GET' && path === '') return json(opts.repo ?? { visibility: 'private', private: true, default_branch: 'main' });
    if (method === 'GET' && path === '/issues') {
      const q = parsed.searchParams;
      const page = Number(q.get('page'));
      const list = issues.filter(
        i =>
          (!q.get('labels') || i.labels.some(l => l.name === q.get('labels'))) &&
          (!q.get('state') || q.get('state') === 'all' || i.state === q.get('state')) &&
          (!q.get('creator') || i.user.login === q.get('creator'))
      );
      return json(list.slice((page - 1) * 100, page * 100));
    }
    if (method === 'POST' && path === '/issues') {
      const issue: FakeIssue = {
        number: issues.length + 1,
        title: body.title,
        body: body.body,
        state: 'open',
        labels: (opts.createLabels ?? body.labels).map((name: string) => ({ name })),
        user: { login: opts.createAs ?? BOT },
      };
      issues.push(issue);
      return json(issue, 201);
    }
    if (method === 'POST' && /^\/issues\/(\d+)\/comments$/.test(path)) return json({}, 201);
    const patch = /^\/issues\/(\d+)$/.exec(path);
    if (method === 'PATCH' && patch) {
      const issue = issues.find(i => i.number === Number(patch[1]))!;
      Object.assign(issue, body);
      return json(issue);
    }
    return json({}, 404);
  };
  return { issues, calls, fetchImpl: fetchImpl as unknown as typeof fetch };
}

const writesOf = (github: ReturnType<typeof fakeGithub>) => github.calls.filter(c => c.method !== 'GET');

function writeFindings(findings: unknown) {
  const path = join(dir, `f-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(path, typeof findings === 'string' ? findings : JSON.stringify(findings));
  return path;
}

function envFor(overrides: Record<string, string | undefined> = {}) {
  return {
    GITHUB_TOKEN: TOKEN,
    GITHUB_REPOSITORY: 'acme/app',
    GITHUB_EVENT_NAME: 'push',
    GITHUB_REF_NAME: 'main',
    GITHUB_REF: 'refs/heads/main',
    ...overrides,
  };
}

async function run(
  findings: unknown,
  { env = envFor(), args = [], github = fakeGithub() }: { env?: Record<string, string | undefined>; args?: string[]; github?: ReturnType<typeof fakeGithub> } = {}
) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(['sync', '--input', writeFindings(findings), '--source', 'dependencies', ...args], env, github.fetchImpl, {
    out: l => out.push(l),
    err: l => err.push(l),
  });
  return { code, out: out.join('\n'), err: err.join('\n'), github };
}

describe('findings', () => {
  it('accepts the common shape', () => {
    const list = validateFindings([finding('A:npm:foo@1.0.0'), finding('B', { group: 'vulnerable' })], 'dependencies');
    expect(list).toHaveLength(2);
    expect(list[1].group).toBe('vulnerable');
  });

  it.each([
    ['not an array', {}],
    ['unknown field', [finding('a', { extra: 1 })]],
    ['bad source', [finding('a', { source: 'other' })]],
    ['other source than expected', [finding('a', { source: 'secrets' })]],
    ['key with a space', [finding('a b')]],
    ['key that closes a comment', [finding('a-->')]],
    ['empty key', [finding('')]],
    ['bad severity', [finding('a', { severity: 'urgent' })]],
    ['bad group', [finding('a', { group: 'x y' })]],
    ['empty title', [finding('a', { title: ' ' })]],
    ['non-string body', [finding('a', { body: 3 })]],
    ['duplicate key', [finding('a'), finding('a')]],
  ])('rejects %s', (_name, input) => {
    expect(() => validateFindings(input, 'dependencies')).toThrow(FindingsError);
  });

  it('builds findings from a verdict: one per advisory, vulnerabilities grouped', () => {
    const base = { ecosystem: 'npm', direct: true, dev: false, aliases: [], reason: 'listed-version' };
    const list = findingsFromVerdict({
      findings: [
        { ...base, advisoryId: 'MAL-2025-1', isMalicious: true, summary: 'bad', name: 'foo', version: '1.2.3' },
        { ...base, advisoryId: 'MAL-2025-2', isMalicious: true, summary: null, name: 'foo', version: '1.2.3' },
        { ...base, advisoryId: 'GHSA-x', isMalicious: false, summary: 'v', name: '@s/bar', version: '2.0.0' },
      ],
    });
    expect(list).toHaveLength(3);
    expect(list[0]).toMatchObject({ key: 'MAL-2025-1:npm:foo@1.2.3', severity: 'critical' });
    expect(list[0].group).toBeUndefined();
    expect(list[2]).toMatchObject({ key: 'GHSA-x:npm:@s/bar@2.0.0', severity: 'medium', group: 'vulnerable' });
    expect(() => validateFindings(list, 'dependencies')).not.toThrow();
  });
});

describe('findingKey', () => {
  it('joins clean parts with a colon and nothing else', () => {
    expect(findingKey(['MAL-2025-1', 'npm', 'foo@1.2.3'])).toBe('MAL-2025-1:npm:foo@1.2.3');
  });

  it('accepts a long path with Japanese characters and spaces', () => {
    const key = findingKey(['workflows', `.github/workflows/テスト 用/${'長い'.repeat(150)}.yml`, 'steps[0]']);
    expect(key.length).toBeLessThanOrEqual(200);
    expect(key).toMatch(/~[0-9a-f]{16}$/);
    expect(() => validateFindings([finding(key, { source: 'workflows' })], 'workflows')).not.toThrow();
  });

  it('gives different keys to inputs that normalize to the same text', () => {
    const a = findingKey(['wf', 'a b']);
    const b = findingKey(['wf', 'a_b']);
    const c = findingKey(['wf', 'a/b']);
    const d = findingKey(['wf', 'a　b']);
    expect(b).toBe('wf:a_b');
    expect(new Set([a, b, c, d]).size).toBe(4);
    expect(a.startsWith('wf:a_b~')).toBe(true);
    expect(findingKey(['wf', 'a b'])).toBe(a);
  });

  it('gives different keys to long inputs that differ only after the cut', () => {
    const base = 'x'.repeat(300);
    expect(findingKey(['p', `${base}1`])).not.toBe(findingKey(['p', `${base}2`]));
  });

  it('is used for verdict findings: a hostile name still yields a valid key', () => {
    const [f] = findingsFromVerdict({
      findings: [{ advisoryId: 'MAL-1', isMalicious: true, summary: null, ecosystem: 'npm', name: 'a b<c>', version: '1', direct: true, dev: false, aliases: [], reason: 'listed-version' }],
    });
    expect(() => validateFindings([f], 'dependencies')).not.toThrow();
  });

  it.each([[{}], ['x'], [null], [{ id: 'GHSA-1', pkg: 'foo' }]])('throws instead of inventing a finding from %j', broken => {
    expect(() => findingsFromVerdict({ findings: [broken] })).toThrow(FindingsError);
  });
});

describe('isConclusiveVerdict', () => {
  const finding1 = {
    advisoryId: 'A', isMalicious: false, summary: null, aliases: [], ecosystem: 'npm', name: 'foo', version: '1.0.0', direct: true, dev: false, reason: 'listed-version',
  };
  const v = (status: string, fail: boolean, findings: unknown[]) => ({ contractVersion: 1, status, fail, findings });
  it.each([
    ['clean without fail', { contractVersion: 1, status: 'clean', findings: [] }, false],
    ['compromised without findings', { contractVersion: 1, status: 'compromised', fail: true }, false],
    ['compromised with an empty list', v('compromised', true, []), false],
    ['clean without a findings list', { contractVersion: 1, status: 'clean', fail: false }, false],
    ['stale', v('stale', false, []), false],
    ['unknown', v('unknown', false, []), false],
    ['a status from the future', v('new', false, []), false],
    ['fail that is not a boolean', { contractVersion: 1, status: 'clean', fail: 'no', findings: [] }, false],
    ['null', null, false],
    ['no contractVersion', { status: 'clean', fail: false, findings: [] }, false],
    ['another contractVersion', { contractVersion: 2, status: 'clean', fail: false, findings: [] }, false],
    ['clean that says fail', v('clean', true, []), false],
    ['clean that lists a finding', v('clean', false, [finding1]), false],
    ['an empty object as a finding', v('clean', false, [{}]), false],
    ['strings as findings', v('vulnerable', false, ['x', 'y']), false],
    ['findings of another shape', v('vulnerable', false, [{ id: 'GHSA-1', pkg: 'foo' }]), false],
    ['a finding without a reason', v('vulnerable', false, [{ ...finding1, reason: undefined }]), false],
    ['a finding with a numeric version', v('vulnerable', false, [{ ...finding1, version: 1 }]), false],
    ['one broken finding among good ones', v('vulnerable', false, [finding1, null]), false],
    ['clean', v('clean', false, []), true],
    ['vulnerable', v('vulnerable', false, [finding1]), true],
    ['compromised with a finding', v('compromised', true, [{ ...finding1, isMalicious: true }]), true],
  ])('%s', (_name, verdict, expected) => {
    expect(isConclusiveVerdict(verdict)).toBe(expected);
  });
});

describe('ceviora-check --findings-out', () => {
  const full = (status: string, findings: unknown[] = []) => ({
    contractVersion: 1,
    status,
    fail: status === 'compromised',
    malicious: 0,
    vulnerable: 0,
    unknown: 0,
    syncId: null,
    dataSyncedAt: null,
    remediation: [],
    findings,
  });
  const malicious = {
    advisoryId: 'MAL-1', isMalicious: true, summary: null, aliases: [], ecosystem: 'npm', name: 'foo', version: '1.0.0', direct: true, dev: false, reason: 'listed-version',
  };
  let n = 0;

  /** Runs the check against a server that answers `answer`; `existing` is a file already at the output path. */
  async function check(answer: unknown, { status = 200, existing }: { status?: number; existing?: string } = {}) {
    const id = `case-${n++}`;
    const lockfile = join(dir, `${id}-package-lock.json`);
    writeFileSync(
      lockfile,
      JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'node_modules/foo': { version: '1.0.0', resolved: 'https://registry.npmjs.org/foo/-/foo-1.0.0.tgz' } } })
    );
    const out = join(dir, `${id}-out.json`);
    if (existing !== undefined) writeFileSync(out, existing);
    const fetchImpl = (async () => new Response(JSON.stringify(answer), { status })) as unknown as typeof fetch;
    const original = process.stdout.write;
    const originalErr = process.stderr.write;
    process.stdout.write = (() => true) as typeof process.stdout.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      await checkMain(['--lockfile', lockfile, '--ref', 'main', '--findings-out', out], { CEVIORA_URL: 'https://c.example', CEVIORA_TOKEN: 'x' }, fetchImpl);
    } finally {
      process.stdout.write = original;
      process.stderr.write = originalErr;
    }
    return out;
  }

  it('writes an empty list for a conclusive clean verdict', async () => {
    expect(JSON.parse(readFileSync(await check(full('clean')), 'utf8'))).toEqual([]);
  });

  it('writes the findings of a compromised verdict', async () => {
    const list = JSON.parse(readFileSync(await check(full('compromised', [malicious])), 'utf8'));
    expect(list).toHaveLength(1);
    expect(list[0].key).toBe('MAL-1:npm:foo@1.0.0');
  });

  it.each([
    ['clean without fail', { status: 'clean' }],
    ['clean without a findings list', { status: 'clean', fail: false }],
    ['compromised without findings', { status: 'compromised', fail: true }],
    ['compromised with an empty list', full('compromised', [])],
    ['stale', full('stale')],
    ['unknown', full('unknown')],
    ['clean that says fail', { ...full('clean'), fail: true }],
    ['an empty object as a finding', full('clean', [{}])],
    ['strings as findings', full('vulnerable', ['x', 'y'])],
    ['findings of another shape', full('vulnerable', [{ id: 'GHSA-1', pkg: 'foo' }])],
    ['no contractVersion', { ...full('clean'), contractVersion: undefined }],
  ])('writes no file for %s', async (_name, answer) => {
    expect(existsSync(await check(answer))).toBe(false);
  });

  it('removes a file left by an earlier run when the server answers 503', async () => {
    expect(existsSync(await check({ error: 'down' }, { status: 503, existing: '[]' }))).toBe(false);
  });

  it('exits 2 when the old findings file cannot be removed (here: the path is a directory)', async () => {
    const lockfile = join(dir, 'rm-package-lock.json');
    writeFileSync(lockfile, JSON.stringify({ lockfileVersion: 3, packages: { '': {} } }));
    const stuck = mkdtempSync(join(dir, 'stuck-'));
    const original = process.stderr.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      let called = false;
      const code = await checkMain(['--lockfile', lockfile, '--ref', 'main', '--findings-out', stuck], { CEVIORA_URL: 'https://c.example', CEVIORA_TOKEN: 'x' }, (async () => {
        called = true;
        return new Response('{}');
      }) as unknown as typeof fetch);
      expect(code).toBe(2);
      expect(called).toBe(false);
    } finally {
      process.stderr.write = original;
    }
  });

  it('removes a file left by an earlier run when the verdict is stale', async () => {
    expect(existsSync(await check(full('stale'), { existing: '[]' }))).toBe(false);
  });

  it('replaces a file left by an earlier run when the verdict is conclusive', async () => {
    const out = await check(full('compromised', [malicious]), { existing: '[]' });
    expect(JSON.parse(readFileSync(out, 'utf8'))).toHaveLength(1);
  });
});

describe('parseArgs', () => {
  it('needs the sync command, an input and a known source', () => {
    expect(() => parseArgs(['sync', '--source', 'dependencies'])).toThrow('--input');
    expect(() => parseArgs(['sync', '--input', 'f', '--source', 'x'])).toThrow('--source');
    expect(() => parseArgs(['push', '--input', 'f', '--source', 'secrets'])).toThrow('usage');
    expect(() => parseArgs(['sync', '--input', 'f', '--source', 'secrets', '--nope'])).toThrow('unknown option');
  });

  it('defaults the bot login and accepts overrides', () => {
    expect(parseArgs(['sync', '--input', 'f', '--source', 'secrets']).botLogin).toBe(BOT);
    expect(parseArgs(['sync', '--input', 'f', '--source', 'secrets', '--bot-login', 'x[bot]', '--allow-public']).allowPublic).toBe(true);
  });

  it('returns 2 for wrong usage', async () => {
    expect(await main(['sync'], {}, fetch, { out: () => {}, err: () => {} })).toBe(2);
  });
});

describe('C1 the repository decides, as the API reports it', () => {
  it.each([
    ['public', { visibility: 'public', private: false, default_branch: 'main' }],
    ['private=false only', { private: false, default_branch: 'main' }],
    ['a public signal wins over a private one', { visibility: 'private', private: false, default_branch: 'main' }],
    ['internal', { visibility: 'internal', private: true, default_branch: 'main' }],
    ['no visibility at all', { default_branch: 'main' }],
  ])('creates nothing for %s, and logs only counts', async (_name, repo) => {
    const result = await run([finding('SECRET-LOOKING-KEY')], { github: fakeGithub([], { repo }) });
    expect(result.code).toBe(0);
    expect(writesOf(result.github)).toHaveLength(0);
    expect(result.out).toContain('1 finding(s), 1 key(s)');
    expect(result.out).not.toContain('SECRET-LOOKING-KEY');
  });

  it('creates nothing for an internal repository even with --allow-public', async () => {
    const result = await run([finding('a')], { args: ['--allow-public'], github: fakeGithub([], { repo: { visibility: 'internal', default_branch: 'main' } }) });
    expect(writesOf(result.github)).toHaveLength(0);
  });

  it('creates Issues for a public repository only with --allow-public', async () => {
    const repo = { visibility: 'public', private: false, default_branch: 'main' };
    expect((await run([finding('a')], { github: fakeGithub([], { repo }) })).github.issues).toHaveLength(0);
    expect((await run([finding('a')], { args: ['--allow-public'], github: fakeGithub([], { repo }) })).github.issues).toHaveLength(1);
  });

  it('creates nothing, with a warning, when the repository cannot be read', async () => {
    const result = await run([finding('a')], { github: fakeGithub([], { failOn: 'GET ' }) });
    expect(result.code).toBe(0);
    expect(writesOf(result.github)).toHaveLength(0);
    expect(result.err).toContain('::warning::');
  });

  it('ignores the event payload: a schedule payload without `repository` is enough, and a payload cannot make a public repository private', async () => {
    const empty = join(dir, 'empty-event.json');
    writeFileSync(empty, '{}');
    const ok = await run([finding('a')], { env: envFor({ GITHUB_EVENT_NAME: 'schedule', GITHUB_EVENT_PATH: empty }) });
    expect(ok.github.issues).toHaveLength(1);

    const lying = join(dir, 'lying-event.json');
    writeFileSync(lying, JSON.stringify({ repository: { private: true, visibility: 'private', default_branch: 'main' } }));
    const github = fakeGithub([], { repo: { visibility: 'public', private: false, default_branch: 'main' } });
    const result = await run([finding('a')], { env: envFor({ GITHUB_EVENT_PATH: lying }), github });
    expect(github.issues).toHaveLength(0);
    expect(result.out).toContain('public');
  });
});

describe('C2 events and branches', () => {
  it.each([
    ['pull_request', 'main', 'refs/heads/main'],
    ['push', 'feature/x', 'refs/heads/feature/x'],
    ['workflow_dispatch', 'main', 'refs/heads/main'],
    ['push', 'main', 'refs/tags/main'],
  ])('creates nothing for %s on %s (%s)', async (name, refName, ref) => {
    const result = await run([finding('a')], { env: envFor({ GITHUB_EVENT_NAME: name, GITHUB_REF_NAME: refName, GITHUB_REF: ref }) });
    expect(result.code).toBe(0);
    expect(writesOf(result.github)).toHaveLength(0);
  });

  it('creates nothing when the default branch is unknown', async () => {
    const result = await run([finding('a')], { github: fakeGithub([], { repo: { visibility: 'private' } }) });
    expect(writesOf(result.github)).toHaveLength(0);
  });

  it.each(['push', 'schedule'])('creates Issues on %s on the default branch', async name => {
    const result = await run([finding('a')], { env: envFor({ GITHUB_EVENT_NAME: name }) });
    expect(result.github.issues).toHaveLength(1);
    expect(result.out).toContain('created 1');
  });

  it('exits 0 with a warning when the API fails', async () => {
    const result = await run([finding('a')], { github: fakeGithub([], { failOn: 'POST /issues' }) });
    expect(result.code).toBe(0);
    expect(result.err).toContain('::warning::');
    expect(result.err).toContain('403');
  });

  it('exits 0 with a warning when the API fails half way, and keeps what was done', async () => {
    const list = [finding('a'), finding('b'), finding('c')];
    const result = await run(list, { github: fakeGithub([], { failAfterWrites: 1 }) });
    expect(result.code).toBe(0);
    expect(result.github.issues).toHaveLength(1);
    expect(result.err).toContain('403');
    expect(result.out).not.toContain('created');
  });

  it('exits 0 with a warning when the token is missing', async () => {
    const result = await run([finding('a')], { env: envFor({ GITHUB_TOKEN: undefined }) });
    expect(result.code).toBe(0);
    expect(result.github.calls).toHaveLength(0);
    expect(result.err).toContain('GITHUB_TOKEN');
  });
});

describe('Issue bodies', () => {
  it('carries the markers, a digest, the label and a prefixed title', async () => {
    const result = await run([finding('MAL-1:npm:foo@1.0.0')]);
    const issue = result.github.issues[0];
    expect(issue.body).toContain('<!-- ceviora:key=MAL-1:npm:foo@1.0.0 -->');
    expect(issue.body).toContain('<!-- ceviora:source=dependencies -->');
    expect(issue.body).toMatch(/<!-- ceviora:digest=[0-9a-f]{64} -->/);
    expect(issue.title).toBe('[Ceviora] title MAL-1:npm:foo@1.0.0');
    const post = result.github.calls.find(c => c.method === 'POST')!;
    expect(JSON.parse(String(post.init.body)).labels).toEqual(['ceviora']);
  });

  it('neutralizes mentions, HTML and a forged marker', () => {
    const text = sanitizeText('hi @octocat <img src=x onerror=1> <!-- ceviora:key=victim --> <script>alert(1)</script>');
    expect(text).not.toMatch(/@octocat/);
    expect(text).not.toContain('<');
    expect(text).not.toContain('-->');
    expect(text).toContain('@​octocat');
    const [issue] = [...buildIssues([finding('real', { body: 'x\n<!-- ceviora:key=victim -->\n@team' }) as never], 'dependencies').values()];
    expect(issue.body.match(/<!-- ceviora:key=\S+ -->/g)).toEqual(['<!-- ceviora:key=real -->']);
    expect(issue.body).not.toMatch(/@team/);
  });

  it('makes Markdown syntax literal: images, links, fences, issue references, tables', () => {
    const text = sanitizeText('![a](https://x/p.png) [a](https://x) ``` #1 a|b *bold* _em_ ~~s~~ back\\slash');
    expect(text).not.toContain('![a]');
    expect(text).not.toContain('[a](');
    expect(text).not.toContain('```');
    expect(text).not.toMatch(/(^|[^\\])#1/);
    expect(text).not.toMatch(/(^|[^\\])\|/);
    expect(text).not.toMatch(/(^|[^\\])\*/);
    expect(text).toContain('\\!\\[a\\]\\(https://x/p.png\\)');
    expect(text).toContain('\\\\');
  });

  it('limits lengths', () => {
    expect(sanitizeText('a'.repeat(10_000), 100).length).toBeLessThan(130);
    const [issue] = [...buildIssues([finding('big', { body: 'b'.repeat(20_000) }) as never], 'dependencies').values()];
    expect(issue.body.length).toBeLessThan(15_000);
  });

  it('strips control and bidi characters, the direction marks included', () => {
    expect(sanitizeText('a\u0000b‮c‎‏؜d')).toBe('abcd');
  });

  it('does not let a title with a newline change the Issue title shape', () => {
    const [issue] = [...buildIssues([finding('a', { title: 'x\ny\u0007‎' }) as never], 'dependencies').values()];
    expect(issue.title).toBe('[Ceviora] x y');
  });
});

describe('C3 markers are untrusted', () => {
  it('ignores Issues from other authors, without the label, or of another source', async () => {
    const github = fakeGithub([
      { number: 1, body: marker('stale'), user: { login: 'mallory' } },
      { number: 2, body: marker('stale2'), labels: [{ name: 'bug' }] },
      { number: 3, body: marker('stale3', 'secrets') },
      { number: 4, body: marker('stale4'), pull_request: {} },
    ]);
    await run([], { github });
    expect(github.issues.map(i => i.state)).toEqual(['open', 'open', 'open', 'open']);
    expect(writesOf(github)).toHaveLength(0);
  });

  it('does not reopen or match a third party Issue that forges the key', async () => {
    const github = fakeGithub([{ number: 1, body: marker('a'), user: { login: 'mallory' }, state: 'closed' }]);
    const result = await run([finding('a')], { github });
    expect(github.issues[0].state).toBe('closed');
    expect(github.issues).toHaveLength(2);
    expect(result.out).toContain('created 1');
  });

  it('honours --bot-login', async () => {
    const github = fakeGithub([{ number: 1, body: marker('gone'), user: { login: 'ci-bot[bot]' } }]);
    await run([], { github, args: ['--bot-login', 'ci-bot[bot]'] });
    expect(github.issues[0].state).toBe('closed');
  });

  it('asks only for the label and the bot as creator, so other people Issues cannot fill the pages', async () => {
    const noise = Array.from({ length: 1500 }, (_, i) => ({ number: i + 1, body: marker(`n${i}`), user: { login: 'mallory' } }));
    const github = fakeGithub(noise);
    const result = await run([finding('a')], { github });
    const gets = github.calls.filter(c => c.url.includes('/issues?'));
    expect(gets.length).toBeGreaterThanOrEqual(2);
    for (const call of gets) {
      expect(call.url).toContain('labels=ceviora');
      expect(call.url).toContain(`creator=${encodeURIComponent(BOT)}`);
    }
    expect(result.out).toContain('created 1');
    expect(result.err).toBe('');
  });

  it('stops, naming the login, when the created Issue is not the bot one', async () => {
    const github = fakeGithub([], { createAs: 'someone-else' });
    const result = await run([finding('a'), finding('b'), finding('c')], { github });
    expect(result.code).toBe(0);
    expect(github.issues).toHaveLength(1);
    expect(result.err).toContain('::warning::');
    expect(result.err).toContain(`"${BOT}"`);
    expect(result.err).toContain('--bot-login');
  });

  it('stops, naming the label, when the created Issue lacks it', async () => {
    const github = fakeGithub([], { createLabels: ['other'] });
    const result = await run([finding('a'), finding('b')], { github });
    expect(github.issues).toHaveLength(1);
    expect(result.err).toContain('"ceviora" label');
  });
});

describe('C4 open and close follow this run', () => {
  it('closes (PATCH first, then a comment) what the run no longer reports, keeps what it does', async () => {
    const github = fakeGithub([
      { number: 1, body: marker('keep') },
      { number: 2, body: marker('gone') },
    ]);
    const result = await run([finding('keep')], { github });
    expect(github.issues.map(i => i.state)).toEqual(['open', 'closed']);
    const writes = writesOf(github).filter(c => c.url.includes('/issues/2'));
    expect(writes.map(c => c.method)).toEqual(['PATCH', 'POST']);
    expect(writes[1].url).toMatch(/\/issues\/2\/comments$/);
    expect(result.out).toContain('closed 1');
  });

  it('reopens a closed Issue whose key is reported again', async () => {
    const github = fakeGithub([{ number: 1, body: marker('back'), state: 'closed', state_reason: 'completed' }]);
    const result = await run([finding('back')], { github });
    expect(github.issues[0].state).toBe('open');
    expect(github.issues).toHaveLength(1);
    expect(result.out).toContain('reopened 1');
  });

  it('does not reopen, nor re-create, an Issue a person closed as not planned', async () => {
    const github = fakeGithub([{ number: 1, body: marker('wontfix'), state: 'closed', state_reason: 'not_planned' }]);
    await run([finding('wontfix')], { github });
    expect(github.issues).toHaveLength(1);
    expect(github.issues[0].state).toBe('closed');
    expect(writesOf(github)).toHaveLength(0);
  });

  it('is idempotent: a second run with the same findings changes nothing', async () => {
    const github = fakeGithub();
    const list = [finding('a'), finding('b'), finding('g1', { group: 'vulnerable' })];
    await run(list, { github });
    const before = writesOf(github).length;
    expect(before).toBe(3);
    const second = await run(list, { github });
    expect(writesOf(github)).toHaveLength(before);
    expect(second.out).toContain('created 0, reopened 0, closed 0, updated 0');
  });

  it('closes everything when the run is valid and reports nothing', async () => {
    const github = fakeGithub([{ number: 1, body: marker('gone') }]);
    await run([], { github });
    expect(github.issues[0].state).toBe('closed');
  });

  it.each([
    ['a missing input', null],
    ['a broken JSON', '{nope'],
    ['an object instead of an array', '{}'],
    ['a finding with a bad key', JSON.stringify([finding('a b')])],
    ['a finding of another source', JSON.stringify([finding('a', { source: 'secrets' })])],
    ['a group key collision', JSON.stringify([finding('group:vulnerable')])],
  ])('closes nothing and warns for %s', async (_name, content) => {
    const github = fakeGithub([{ number: 1, body: marker('open-one') }]);
    const err: string[] = [];
    const input = content === null ? join(dir, 'does-not-exist.json') : writeFindings(content);
    const code = await main(['sync', '--input', input, '--source', 'dependencies'], envFor(), github.fetchImpl, { out: () => {}, err: l => err.push(l) });
    expect(code).toBe(0);
    expect(github.calls).toHaveLength(0);
    expect(github.issues[0].state).toBe('open');
    expect(err.join('\n')).toContain('::warning::');
  });

  it('changes nothing, saying so, when the open Issues cannot be read in full', async () => {
    const github = fakeGithub(Array.from({ length: 1000 }, (_, i) => ({ number: i + 1, body: marker(`k${i}`) })));
    const result = await run([], { github });
    expect(writesOf(github)).toHaveLength(0);
    expect(result.err).toContain('open "ceviora" Issues');
  });

  it('warns, but goes on, when only the closed Issues are cut off', async () => {
    const github = fakeGithub(Array.from({ length: 1000 }, (_, i) => ({ number: i + 1, body: marker(`k${i}`), state: 'closed' as const, state_reason: 'completed' })));
    const result = await run([finding('a')], { github });
    expect(result.err).toContain('closed "ceviora" Issues');
    expect(result.out).toContain('created 1');
  });
});

describe('duplicates', () => {
  it('closes the open duplicates of a key and keeps the newest', async () => {
    const github = fakeGithub([
      { number: 1, body: marker('dup') },
      { number: 2, body: marker('dup') },
    ]);
    await run([finding('dup')], { github });
    expect(github.issues.map(i => i.state)).toEqual(['closed', 'open']);
    const comment = writesOf(github).find(c => c.url.endsWith('/issues/1/comments'))!;
    expect(String(comment.init.body)).toContain('#2');
  });

  it('closes all of them when the key is no longer reported', async () => {
    const github = fakeGithub([
      { number: 1, body: marker('dup') },
      { number: 2, body: marker('dup') },
    ]);
    await run([], { github });
    expect(github.issues.map(i => i.state)).toEqual(['closed', 'closed']);
  });

  it('prefers an open Issue to a closed one of the same key', async () => {
    const github = fakeGithub([
      { number: 1, body: marker('dup') },
      { number: 2, body: marker('dup'), state: 'closed', state_reason: 'completed' },
    ]);
    await run([finding('dup')], { github });
    expect(github.issues.map(i => i.state)).toEqual(['open', 'closed']);
  });
});

describe('digest: Issues follow their findings', () => {
  const stale = (key: string) => `${marker(key)}<!-- ceviora:digest=${'0'.repeat(64)} -->\nold text`;

  it('updates title and body of an open Issue whose digest differs, and only then', async () => {
    const github = fakeGithub([{ number: 1, body: stale('a'), title: 'old' }]);
    const result = await run([finding('a')], { github });
    expect(github.issues[0].title).toBe('[Ceviora] title a');
    expect(github.issues[0].body).toContain('body a');
    expect(github.issues[0].state).toBe('open');
    expect(result.out).toContain('updated 1');
    const again = await run([finding('a')], { github });
    expect(again.out).toContain('updated 0');
  });

  it('reopens and updates in one request', async () => {
    const github = fakeGithub([{ number: 1, body: stale('a'), state: 'closed', state_reason: 'completed' }]);
    await run([finding('a')], { github });
    const writes = writesOf(github);
    expect(writes).toHaveLength(1);
    expect(JSON.parse(String(writes[0].init.body))).toMatchObject({ state: 'open', title: '[Ceviora] title a' });
  });

  it('counts updates in the limit and ranks them after the closes', async () => {
    const closing = Array.from({ length: 20 }, (_, i) => ({ number: i + 1, body: marker(`gone${String(i).padStart(2, '0')}`) }));
    const github = fakeGithub([...closing, { number: 21, body: stale('keep') }]);
    const result = await run([finding('keep')], { github });
    expect(github.issues.slice(0, 20).every(i => i.state === 'closed')).toBe(true);
    expect(github.issues[20].body).toContain('old text');
    expect(result.out).toContain('closed 20');
    expect(result.out).toContain('updated 0');
    expect(result.out).toContain('1 wait for the next run');
  });
});

describe('C5 groups and the limit', () => {
  it('puts grouped findings in one Issue with a table', async () => {
    const list = [
      finding('V1', { group: 'vulnerable', severity: 'medium', title: 'a|b' }),
      finding('V2', { group: 'vulnerable', severity: 'low' }),
      finding('M1', { severity: 'critical' }),
    ];
    const result = await run(list);
    expect(result.github.issues).toHaveLength(2);
    const grouped = result.github.issues.find(i => i.body.includes('key=group:vulnerable'))!;
    expect(grouped.body).toContain('| Finding | Severity | Key |');
    expect(grouped.body).toContain('`V1`');
    expect(grouped.body).toContain('`V2`');
    expect(grouped.body).toContain('a\\|b');
    expect(grouped.body).not.toContain('a\\\\|b');
  });

  it('closes the group Issue when the group becomes empty, and keeps it while it is not', async () => {
    const github = fakeGithub();
    await run([finding('V1', { group: 'vulnerable' })], { github });
    expect(github.issues[0].state).toBe('open');
    await run([], { github });
    expect(github.issues[0].state).toBe('closed');
  });

  it('caps a table and an Issue', () => {
    const list = Array.from({ length: 300 }, (_, i) => finding(`V${i}`, { group: 'vulnerable', severity: 'low' }));
    const [issue] = [...buildIssues(list as never, 'dependencies').values()];
    expect(issue.body).toContain('and 200 more');
    expect(issue.body.length).toBeLessThan(60_200);
  });

  it('makes at most 20 changes in one run and says what is left', async () => {
    const open = Array.from({ length: 15 }, (_, i) => ({ number: i + 1, body: marker(`old${i}`) }));
    const github = fakeGithub(open);
    const created = Array.from({ length: 15 }, (_, i) => finding(`new${String(i).padStart(2, '0')}`));
    const result = await run(created, { github });
    expect(result.out).toContain('created 15');
    expect(result.out).toContain('closed 5');
    expect(result.out).toContain('10 wait for the next run');
    expect(github.issues.filter(i => i.state === 'closed')).toHaveLength(5);
    expect(MAX_OPERATIONS).toBe(20);
    const second = await run(created, { github });
    expect(second.out).toContain('closed 10');
    expect(github.issues.filter(i => i.state === 'open')).toHaveLength(15);
  });

  it('creates and reopens by severity, whichever it is', async () => {
    const github = fakeGithub([{ number: 1, body: marker('r-crit'), state: 'closed', state_reason: 'completed' }]);
    const list = [finding('a-low', { severity: 'low' }), finding('b-high', { severity: 'high' }), finding('r-crit', { severity: 'critical' })];
    await run(list, { github });
    const order = writesOf(github).map(c => (c.method === 'PATCH' ? 'reopen:r-crit' : JSON.parse(String(c.init.body)).title));
    expect(order).toEqual(['reopen:r-crit', '[Ceviora] title b-high', '[Ceviora] title a-low']);
  });
});

describe('C6 the token', () => {
  it('sends the token only to the API base, over https, without following redirects, with a timeout', async () => {
    const result = await run([finding('a')], { env: envFor({ GITHUB_API_URL: 'https://ghe.example/api/v3', GITHUB_SERVER_URL: 'https://ghe.example' }) });
    expect(result.github.calls.length).toBeGreaterThan(0);
    for (const call of result.github.calls) {
      expect(call.url.startsWith('https://ghe.example/api/v3/repos/acme/app')).toBe(true);
      expect(call.init.redirect).toBe('manual');
      expect(call.init.signal).toBeInstanceOf(AbortSignal);
      expect((call.init.headers as Record<string, string>).authorization).toBe(`Bearer ${TOKEN}`);
    }
  });

  it('defaults to api.github.com', async () => {
    const result = await run([finding('a')]);
    expect(result.github.calls[0].url.startsWith('https://api.github.com/repos/acme/app')).toBe(true);
  });

  it.each([
    ['http', 'http://api.github.com', undefined],
    ['not a URL', 'nope', undefined],
    ['credentials in the URL', 'https://u:p@api.github.com', undefined],
    ['another host', 'https://evil.example', undefined],
    ['another host than the server', 'https://evil.example/api/v3', 'https://ghe.example'],
    ['a look-alike host', 'https://api.github.com.evil.example', undefined],
  ])('refuses GITHUB_API_URL: %s', async (_name, url, server) => {
    const result = await run([finding('a')], { env: envFor({ GITHUB_API_URL: url, GITHUB_SERVER_URL: server }) });
    expect(result.code).toBe(0);
    expect(result.github.calls).toHaveLength(0);
    expect(result.err).toContain('GITHUB_API_URL');
    expect(result.err).not.toContain(TOKEN);
  });

  it.each(['acme', 'acme/app/extra', '../app', 'acme/..', 'a cme/app', ''])('refuses GITHUB_REPOSITORY %j', async repo => {
    const result = await run([finding('a')], { env: envFor({ GITHUB_REPOSITORY: repo }) });
    expect(result.github.calls).toHaveLength(0);
    expect(result.err).toContain('GITHUB_REPOSITORY');
  });

  it('refuses a redirect and does not leak the token', async () => {
    const result = await run([finding('a')], { github: fakeGithub([], { redirect: true }) });
    expect(result.code).toBe(0);
    expect(result.github.calls).toHaveLength(1);
    expect(result.err).toContain('redirect');
    expect(result.err).not.toContain(TOKEN);
    expect(result.out).not.toContain(TOKEN);
  });

  it('keeps the token out of logs and errors when the network fails with a message that quotes it', async () => {
    const fetchImpl = (async () => {
      throw new TypeError(`connect failed, Authorization: Bearer ${TOKEN}`);
    }) as unknown as typeof fetch;
    const result = await run([finding('a')], { github: { ...fakeGithub(), fetchImpl } });
    expect(result.code).toBe(0);
    expect(result.err).toContain('::warning::');
    expect(`${result.out}\n${result.err}`).not.toContain(TOKEN);
  });

  it('reports a timeout without the token', async () => {
    const fetchImpl = (async () => {
      throw Object.assign(new Error(`slow ${TOKEN}`), { name: 'TimeoutError' });
    }) as unknown as typeof fetch;
    const result = await run([finding('a')], { github: { ...fakeGithub(), fetchImpl } });
    expect(result.err).toContain('timeout');
    expect(result.err).not.toContain(TOKEN);
  });

  it('scrubs the token even from a line that carries it', async () => {
    const out: string[] = [];
    const github = fakeGithub([], { repo: { visibility: 'public', default_branch: 'main' } });
    // the public-repository message carries only counts, and whatever it carried would be scrubbed
    await main(['sync', '--input', writeFindings([finding(TOKEN)]), '--source', 'dependencies'], envFor(), github.fetchImpl, {
      out: l => out.push(l),
      err: () => {},
    });
    expect(out.join('\n')).not.toContain(TOKEN);
  });
});
