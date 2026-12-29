// @vitest-environment node
// scripts/replay-incident-from-osv.mjs with a fake fetch: it asks the OSV bucket the server's sync uses, one GET per
// advisory, and turns the listed npm versions into a sorted `match.npm`. Nothing here touches the network.
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  ECOSYSTEM,
  fetchAdvisory,
  main,
  npmVersions,
  OSV_BUCKET,
  OsvError,
} from '../../../scripts/replay-incident-from-osv.mjs';
import { validateIncident } from '../../../cli/lib/replay-incident.mjs';

const advisory = (id: string, affected: unknown[], over = {}) => ({
  id,
  affected,
  ...over,
});
const npmPkg = (name: string, versions: string[]) => ({
  package: { ecosystem: 'npm', name },
  versions,
});
const rangePkg = (name: string) => ({
  package: { ecosystem: 'npm', name },
  ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }] }],
});
const answer = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), { status: 200, ...init });
const URL_OF = (id: string) => `${OSV_BUCKET}/npm/${id}.json`;

function osv(table: Record<string, unknown>) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const id = url.split('/').pop()!.replace('.json', '');
    return id in table
      ? answer(table[id])
      : new Response('{}', { status: 404 });
  });
  return { calls, fetchImpl };
}

const run = async (argv: string[], table: Record<string, unknown>) => {
  const { calls, fetchImpl } = osv(table);
  let out = '';
  let err = '';
  const files: Record<string, string> = {};
  const code = await main(argv, {
    fetchImpl: fetchImpl as unknown as typeof fetch,
    stdout: (s: string) => (out += s),
    stderr: (s: string) => (err += s),
    writeFile: (path: string, text: string) => void (files[path] = text),
    nowMs: () => Date.parse('2026-11-15T00:00:00Z'),
  });
  return { code, out, err, calls, files };
};

describe('the list', () => {
  const table = {
    'MAL-2026-1': advisory('MAL-2026-1', [
      npmPkg('keyv', ['6.0.0']),
      npmPkg('@cacheable/utils', ['2.5.1', '2.5.0']),
    ]),
    'GHSA-aaaa-bbbb-cccc': advisory('GHSA-aaaa-bbbb-cccc', [
      npmPkg('keyv', ['6.0.0', '6.0.1']),
      { package: { ecosystem: 'PyPI', name: 'x' }, versions: ['1'] },
    ]),
  };

  it('prints the advisories, a sorted, de-duplicated name@version list, and where each came from', async () => {
    const r = await run(['MAL-2026-1', 'GHSA-aaaa-bbbb-cccc'], table);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toEqual({
      advisories: ['GHSA-aaaa-bbbb-cccc', 'MAL-2026-1'],
      npm: [
        '@cacheable/utils@2.5.0',
        '@cacheable/utils@2.5.1',
        'keyv@6.0.0',
        'keyv@6.0.1',
      ],
      rangesOnly: [],
      complete: true,
      sources: [
        {
          url: 'https://osv.dev/vulnerability/GHSA-aaaa-bbbb-cccc',
          retrievedAt: '2026-11-15',
        },
        {
          url: 'https://osv.dev/vulnerability/MAL-2026-1',
          retrievedAt: '2026-11-15',
        },
      ],
    });
  });

  it('gives the same output for the same advisories in any order, and for a repeated id', async () => {
    const a = await run(['MAL-2026-1', 'GHSA-aaaa-bbbb-cccc'], table);
    const b = await run(
      ['GHSA-aaaa-bbbb-cccc', 'MAL-2026-1', 'MAL-2026-1'],
      table
    );
    expect(b.out).toBe(a.out);
    expect(b.calls).toHaveLength(2); // a repeated id is asked once
  });

  it('the list is valid for a definition', async () => {
    const { npm } = JSON.parse((await run(['MAL-2026-1'], table)).out);
    const definition = validateIncident({
      schema: 'ceviora-incident/1',
      id: 'x',
      title: 'T',
      kind: 'npm-campaign',
      period: { start: '2026-08-04T09:35:00Z', end: '2026-08-05T00:00:00Z' },
      match: { npm },
      variants: {
        readsRunnerMemory: false,
        wiper: false,
        selfPropagating: false,
      },
      steps: [{ text: 'Revoke' }],
      sources: [
        {
          url: 'https://osv.dev/vulnerability/MAL-2026-1',
          retrievedAt: '2026-11-14',
        },
      ],
    });
    expect(definition.match.npm).toEqual(npm);
  });

  it('writes to a file with --out instead of printing', async () => {
    const r = await run(['MAL-2026-1', '--out', 'list.json'], table);
    expect(r.out).toBe('');
    expect(JSON.parse(r.files['list.json']).npm).toContain('keyv@6.0.0');
  });
});

describe('a list that is only a lower bound', () => {
  it('counts per package: a package with only ranges is listed in rangesOnly, and the exit code is 3', async () => {
    const r = await run(['MAL-2026-1'], {
      'MAL-2026-1': advisory('MAL-2026-1', [
        npmPkg('listed', ['1.0.0']),
        rangePkg('ranged'),
        rangePkg('listed'),
      ]),
    });
    expect(r.code).toBe(3);
    const out = JSON.parse(r.out);
    expect(out).toMatchObject({
      npm: ['listed@1.0.0'],
      rangesOnly: ['ranged'],
      complete: false,
    });
    expect(r.err).toMatch(/1 package\(s\) have only version ranges/);
  });

  it('a package that has versions in one advisory and ranges in another is listed', () => {
    const { npm, rangesOnly } = npmVersions([
      advisory('MAL-1', [rangePkg('a')]),
      advisory('MAL-2', [npmPkg('a', ['1.0.0'])]),
    ]);
    expect({ npm, rangesOnly }).toEqual({ npm: ['a@1.0.0'], rangesOnly: [] });
  });

  it('a withdrawn advisory is noted and adds nothing', () => {
    const { npm, rangesOnly, notes } = npmVersions([
      advisory('MAL-1', [npmPkg('a', ['1.0.0'])], {
        withdrawn: '2026-09-01T00:00:00Z',
      }),
      advisory('MAL-2', [npmPkg('b', ['2.0.0'])]),
    ]);
    expect(npm).toEqual(['b@2.0.0']);
    expect(rangesOnly).toEqual([]);
    expect(notes).toEqual(['MAL-1: withdrawn on 2026-09-01, not used']);
  });

  it('skips versions that are not valid, and says so', () => {
    const { npm, notes } = npmVersions([
      advisory('MAL-1', [
        npmPkg('ok', ['1.0.0']),
        npmPkg('Bad Name', ['1.0.0']),
        npmPkg('ok2', ['1 0']),
      ]),
      advisory('MAL-2', []),
    ]);
    expect(npm).toEqual(['ok@1.0.0']);
    expect(notes.join('\n')).toMatch(/not a valid npm name and version/);
    expect(notes.join('\n')).toMatch(/MAL-2: no explicit npm version/);
  });

  it('tolerates an advisory with no affected list', () => {
    expect(npmVersions([{ id: 'MAL-1' }]).npm).toEqual([]);
  });
});

describe('what is asked', () => {
  it("asks the server's OSV bucket only, with a GET, no credentials and no redirect following", async () => {
    const r = await run(['MAL-2026-1'], {
      'MAL-2026-1': advisory('MAL-2026-1', [npmPkg('a', ['1.0.0'])]),
    });
    expect(r.calls.map(c => c.url)).toEqual([URL_OF('MAL-2026-1')]);
    const init = r.calls[0].init;
    expect(init.method).toBe('GET');
    expect(init.redirect).toBe('manual');
    expect(JSON.stringify(init.headers)).not.toMatch(/authorization|cookie/i);
  });

  it('is the bucket and the path shape of app/lib/supply-chain/osv-source.ts', () => {
    const source = readFileSync('app/lib/supply-chain/osv-source.ts', 'utf8');
    expect(source).toContain(`export const OSV_BUCKET = '${OSV_BUCKET}';`);
    expect(source).toContain(
      '`${encodeURIComponent(ecosystem)}/${encodeURIComponent(id)}.json`'
    );
    expect(ECOSYSTEM).toBe('npm');
  });

  it.each([
    ['a CVE', 'CVE-2025-30066'],
    ['a path', '../x'],
    ['a URL', 'https://evil.example/MAL-2026-1'],
    ['a query', 'MAL-2026-1?x=y'],
    ['an id with a slash', 'MAL-2026-1/../x'],
    ['lower-case', 'mal-2026-1'],
  ])('refuses %s before any request', async (_n, id) => {
    const r = await run([id], {});
    expect(r.code).toBe(2);
    expect(r.calls).toEqual([]);
    expect(r.out).toBe('');
  });
});

describe('failures print nothing and exit 2', () => {
  const ok = advisory('MAL-2026-1', [npmPkg('a', ['1.0.0'])]);

  it('an advisory the bucket does not have', async () => {
    const r = await run(['MAL-2026-1', 'MAL-2026-2'], { 'MAL-2026-1': ok });
    expect(r.code).toBe(2);
    expect(r.out).toBe('');
    expect(r.err).toMatch(/MAL-2026-2: OSV has no npm record/);
  });

  it('a redirect, an answer for another advisory, one that is not JSON, one that is too large, a network error, a 5xx', async () => {
    const cases: [string, () => Promise<Response>, RegExp][] = [
      [
        'redirect',
        async () =>
          new Response(null, {
            status: 302,
            headers: { location: 'https://evil.example' },
          }),
        /redirect/,
      ],
      [
        'another advisory',
        async () => answer({ id: 'MAL-2026-9' }),
        /another advisory/,
      ],
      ['not json', async () => new Response('<html>'), /not JSON/],
      [
        'too large',
        async () => new Response('x'.repeat(3 * 1024 * 1024)),
        /too large/,
      ],
      [
        'network',
        async () => {
          throw new TypeError('fetch failed');
        },
        /request failed/,
      ],
      ['5xx', async () => new Response('{}', { status: 503 }), /answered 503/],
    ];
    for (const [name, handler, message] of cases) {
      await expect(
        fetchAdvisory('MAL-2026-1', handler as unknown as typeof fetch),
        name
      ).rejects.toThrow(message);
    }
    const good = async () => answer({ id: 'MAL-2026-1' });
    await expect(
      fetchAdvisory('MAL-2026-1', good as unknown as typeof fetch)
    ).resolves.toMatchObject({ id: 'MAL-2026-1' });
    const alias = async () => answer({ id: 'GHSA-x', aliases: ['MAL-2026-1'] });
    await expect(
      fetchAdvisory('MAL-2026-1', alias as unknown as typeof fetch)
    ).resolves.toMatchObject({ id: 'MAL-2026-1' });
    expect(new OsvError('x')).toBeInstanceOf(Error);
  });
});

describe('the real standard streams and files', () => {
  it('prints to standard output, reports to standard error, and writes a real file', async () => {
    const { mkdtempSync, readFileSync: read, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'ceviora-osv-'));
    const stdout = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const table = {
      'MAL-2026-1': advisory('MAL-2026-1', [npmPkg('a', ['1.0.0'])]),
      'MAL-2026-2': advisory('MAL-2026-2', []),
    };
    const fetchImpl = (async (url: string) =>
      answer(
        table[url.split('/').pop()!.replace('.json', '') as keyof typeof table]
      )) as unknown as typeof fetch;
    try {
      expect(await main(['MAL-2026-1'], { fetchImpl })).toBe(0);
      expect(String(stdout.mock.calls[0][0])).toContain('a@1.0.0');
      expect(await main(['MAL-2026-2'], { fetchImpl })).toBe(0);
      expect(String(stderr.mock.calls[0][0])).toMatch(
        /no explicit npm version/
      );
      expect(await main(['--nope'], { fetchImpl })).toBe(2);
      expect(
        await main(['MAL-2026-1', '--out', join(dir, 'l.json')], { fetchImpl })
      ).toBe(0);
      expect(JSON.parse(read(join(dir, 'l.json'), 'utf8')).npm).toEqual([
        'a@1.0.0',
      ]);
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runs as a script', async () => {
    const { spawnSync } = await import('node:child_process');
    const r = spawnSync(
      process.execPath,
      ['scripts/replay-incident-from-osv.mjs', 'not-an-id'],
      { encoding: 'utf8' }
    );
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/not a MAL-, GHSA- or OSV- advisory id/);
  });
});

describe('usage', () => {
  it.each([
    [[]],
    [['--nope']],
    [['--out']],
    [Array.from({ length: 51 }, (_, i) => `MAL-2026-${i}`)],
  ])('%j is exit 2', async argv => {
    const r = await run(argv, {});
    expect(r.code).toBe(2);
    expect(r.calls).toEqual([]);
  });

  it('is wired as a package script', () => {
    const manifest = JSON.parse(readFileSync('package.json', 'utf8'));
    expect(manifest.scripts['replay:osv']).toBe(
      'node scripts/replay-incident-from-osv.mjs'
    );
  });
});
