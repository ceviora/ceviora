// @vitest-environment node
// The shared GitHub request (ceviora-issues and ceviora-replay), the any-registry lockfile option and the yarn.lock
// parser that ceviora-replay added to lockfile.mjs.
import { describe, expect, it, vi } from 'vitest';
import {
  GithubApiError,
  githubRequest,
  readCapped,
  retryDecision,
} from '../../../cli/lib/github-http.mjs';
import {
  packageFromAnyTarballUrl,
  parsePackageLock,
  parsePnpmLock,
  parseYarnLock,
} from '../../../cli/lib/lockfile.mjs';

const headers = (o: Record<string, string> = {}) => new Headers(o);
const base = {
  token: 'T',
  userAgent: 'test',
  where: 'GET /x',
  url: 'https://api.github.com/x',
};
const send = (fetchImpl: unknown, over: Record<string, unknown> = {}) =>
  githubRequest({ ...base, fetchImpl: fetchImpl as typeof fetch, ...over });

describe('retryDecision (pure)', () => {
  const NOW = 1_800_000_000_000;
  const d = (status: number, h: Record<string, string> = {}, attempt = 0) =>
    retryDecision({
      status,
      headers: headers(h),
      attempt,
      nowMs: NOW,
      maxWaitMs: 600_000,
    });

  it.each([
    ['200', 200, {}, null],
    ['404', 404, {}, null],
    ['a plain 403', 403, {}, null],
    ['429 with retry-after', 429, { 'retry-after': '5' }, 5000],
    ['403 with retry-after', 403, { 'retry-after': '2' }, 2000],
    [
      '403 with no quota left',
      403,
      {
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': String(NOW / 1000 + 10),
      },
      11_000,
    ],
    ['429 with nothing to go by', 429, {}, 60_000],
    ['a reset in the past', 429, { 'x-ratelimit-reset': '1' }, 1000],
    ['500, first try', 500, {}, 1000],
  ])('%s', (_n, status, h, waitMs) => {
    const r = d(status, h);
    expect(r === null ? null : r.waitMs).toBe(waitMs);
  });

  it('backs off exponentially for a 5xx and marks a wait that is too long', () => {
    expect(d(503, {}, 3)?.waitMs).toBe(8000);
    expect(d(429, { 'retry-after': '3600' })?.tooLong).toBe(true);
  });
});

describe('readCapped', () => {
  it('reads a body under the limit', async () => {
    expect(await readCapped(new Response('hello'), 100)).toBe('hello');
  });

  it('stops a body over the limit while it streams, and a declared length over the limit at once', async () => {
    await expect(readCapped(new Response('x'.repeat(50)), 10)).rejects.toThrow(
      GithubApiError
    );
    const declared = new Response('hi', {
      headers: { 'content-length': '999999' },
    });
    await expect(readCapped(declared, 10)).rejects.toThrow(
      /larger than the limit/
    );
  });

  it('copes with a response that has no stream', async () => {
    const fake = {
      headers: headers(),
      text: async () => 'abc',
    } as unknown as Response;
    expect(await readCapped(fake, 10)).toBe('abc');
    await expect(
      readCapped(
        {
          headers: headers(),
          text: async () => 'x'.repeat(20),
        } as unknown as Response,
        10
      )
    ).rejects.toThrow(GithubApiError);
  });
});

describe('githubRequest', () => {
  it('sends the token only as a bearer header, never follows a redirect, and parses JSON', async () => {
    const f = vi.fn(async () => new Response('{"a":1}'));
    expect(await send(f)).toEqual({ a: 1 });
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).not.toContain('T');
    expect(init.redirect).toBe('manual');
    expect((init.headers as Record<string, string>).authorization).toBe(
      'Bearer T'
    );
  });

  it('refuses an answer larger than maxBytes', async () => {
    await expect(
      send(async () => new Response('x'.repeat(100)), { maxBytes: 10 })
    ).rejects.toThrow(/GET \/x: the answer is larger than the limit/);
  });

  it('reports a redirect, a non-JSON answer and a network error without the token', async () => {
    await expect(
      send(
        async () =>
          new Response(null, {
            status: 301,
            headers: { location: 'https://evil.example' },
          })
      )
    ).rejects.toThrow(/redirect/);
    await expect(send(async () => new Response('not json'))).rejects.toThrow(
      /not JSON/
    );
    const failure = await send(async () => {
      throw new TypeError('connect ECONNREFUSED with T');
    }).catch(e => e);
    expect(failure.message).toBe('GET /x failed (network error)');
  });

  it('retries only when asked to, and waits the time the server named', async () => {
    const calls: number[] = [];
    const f = async () => {
      calls.push(1);
      return calls.length === 1
        ? new Response('{}', { status: 429, headers: { 'retry-after': '4' } })
        : new Response('{"ok":true}');
    };
    await expect(send(f)).rejects.toThrow(/answered 429/); // no retry option: not retried
    calls.length = 0;
    const sleep = vi.fn(async () => {});
    const result = await send(f, {
      retry: { sleep, nowMs: () => 0, retries: 3, maxWaitMs: 600_000 },
    });
    expect(result).toEqual({ ok: true });
    expect(sleep).toHaveBeenCalledWith(4000);
  });

  it('gives up after the retries, and returns null for an allowed 404', async () => {
    const retry = {
      sleep: async () => {},
      nowMs: () => 0,
      retries: 2,
      maxWaitMs: 600_000,
    };
    await expect(
      send(async () => new Response('{}', { status: 502 }), { retry })
    ).rejects.toThrow(/retries exhausted/);
    expect(
      await send(async () => new Response('{}', { status: 404 }), {
        allow404: true,
      })
    ).toBeNull();
    await expect(
      send(async () => new Response('{}', { status: 404 }))
    ).rejects.toThrow(/answered 404/);
  });

  it('a body that breaks while it is read is reported as not readable', async () => {
    const broken = new Response(
      new ReadableStream({
        pull() {
          throw new Error('boom');
        },
      })
    );
    await expect(send(async () => broken)).rejects.toThrow(/not readable/);
  });

  it('returns the text of a raw request, and counts every attempt', async () => {
    const onCall = vi.fn();
    expect(
      await send(async () => new Response('file text'), { raw: true, onCall })
    ).toBe('file text');
    expect(onCall).toHaveBeenCalledTimes(1);
  });
});

describe('lockfiles of any registry (ceviora-replay)', () => {
  it('reads the package a mirror URL serves', () => {
    expect(
      packageFromAnyTarballUrl(
        'https://nexus.corp/repository/npm/keyv/-/keyv-6.0.0.tgz'
      )
    ).toBe('keyv');
    expect(
      packageFromAnyTarballUrl(
        'https://a.example/api/npm/@scope/name/-/name-1.0.0.tgz'
      )
    ).toBe('@scope/name');
    expect(packageFromAnyTarballUrl('https://a.example/pkg.tgz')).toBeNull();
    expect(packageFromAnyTarballUrl('ssh://a.example/x/-/y.tgz')).toBeNull();
    expect(packageFromAnyTarballUrl('not a url')).toBeNull();
  });

  const lock = (resolved: string) =>
    JSON.stringify({
      lockfileVersion: 3,
      packages: { '': {}, 'node_modules/keyv': { version: '6.0.0', resolved } },
    });
  const mirror = 'https://nexus.corp/repository/npm/keyv/-/keyv-6.0.0.tgz';

  it('package-lock.json: a mirror is private for ceviora-check, a package for the replay', () => {
    expect(parsePackageLock(lock(mirror)).components).toEqual([]);
    expect(parsePackageLock(lock(mirror)).skipped.privateRegistry).toBe(1);
    expect(
      parsePackageLock(lock(mirror), { anyRegistry: true }).components
    ).toMatchObject([{ name: 'keyv', version: '6.0.0' }]);
  });

  it('pnpm-lock.yaml: a tarball from a mirror, with and without the option', () => {
    const text = `lockfileVersion: '9.0'\n\npackages:\n\n  keyv@6.0.0:\n    resolution: {tarball: ${mirror}}\n`;
    expect(parsePnpmLock(text).skipped.tarball).toBe(1);
    expect(parsePnpmLock(text, { anyRegistry: true }).components).toMatchObject(
      [{ name: 'keyv' }]
    );
  });
});

describe('parseYarnLock', () => {
  it('reads classic and berry entries, aliases and many specs for one version', () => {
    const classic =
      '# yarn lockfile v1\n\n"@cacheable/utils@^2.0.0", "@cacheable/utils@^2.5.0":\n  version "2.5.1"\n  resolved "https://registry.yarnpkg.com/x"\n\nleft-pad@^1.0.0:\n  version "1.3.0"\n';
    const berry =
      '__metadata:\n  version: 8\n\n"keyv@npm:^6.0.0":\n  version: 6.0.0\n  resolution: "keyv@npm:6.0.0"\n\n"alias@npm:real@^1.0.0":\n  version: 1.2.3\n';
    expect(
      parseYarnLock(classic).components.map(c => `${c.name}@${c.version}`)
    ).toEqual(['@cacheable/utils@2.5.1', 'left-pad@1.3.0']);
    expect(
      parseYarnLock(berry).components.map(c => `${c.name}@${c.version}`)
    ).toEqual(['keyv@6.0.0', 'real@1.2.3']);
  });

  it('reads a berry header that quotes several ranges at once', () => {
    const berry =
      '__metadata:\n  version: 8\n\n"@babel/core@npm:^7.0.0, @babel/core@npm:^7.12.3":\n  version: 7.26.0\n';
    const r = parseYarnLock(berry);
    expect(r.components.map(c => `${c.name}@${c.version}`)).toEqual([
      '@babel/core@7.26.0',
    ]);
    expect(r.skipped.invalid).toBe(0);
  });

  it('skips workspaces and counts git, tarball and local entries instead of guessing', () => {
    const text = [
      '"a@workspace:.":\n  version: 0.0.0-use.local',
      'g1@github:user/repo:\n  version "1.0.0"',
      'g2@git+ssh://git@host/x.git#abc:\n  version "1.0.0"',
      't@https://files.example/t.tgz:\n  version "1.0.0"',
      'l@file:../x:\n  version "1.0.0"',
      'ok@^1.0.0:\n  version "1.0.0"',
    ].join('\n\n');
    const { components, skipped } = parseYarnLock(text + '\n');
    expect(components.map(c => c.name)).toEqual(['ok']);
    expect(skipped).toMatchObject({ git: 2, tarball: 1, local: 1 });
  });

  it('reads nothing from text that is not a lockfile', () => {
    expect(parseYarnLock('nothing here\n').components).toEqual([]);
  });
});
