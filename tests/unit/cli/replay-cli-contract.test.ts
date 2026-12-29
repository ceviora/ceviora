// @vitest-environment node
// The command's contract: exit codes (0 / 2 / 3), shipped definitions by id, files that are never written through a
// symbolic link, control characters, and the definition fields added with the review.
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  main,
  parseArgs,
  resolveIncidentPath,
  safeWrite,
} from '../../../cli/lib/replay-cli.mjs';
import {
  IncidentError,
  validateIncident,
} from '../../../cli/lib/replay-incident.mjs';
import { buildCli } from '../../../scripts/build-cli.mjs';
import {
  SHA,
  SHA2,
  collection,
  incident,
  run,
  usesStep,
  wfFile,
  workflow,
} from './replay-fixtures';

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'ceviora-replay-contract-'));
  dirs.push(d);
  return d;
};
afterAll(() => dirs.forEach(d => rmSync(d, { recursive: true, force: true })));

const WF_TEXT = `permissions:\n  contents: read\n${workflow(`${usesStep('tj-actions/changed-files@v45')}        with:\n          t: \${{ secrets.K }}\n`)}`;
const NOW = Date.parse('2026-11-14T00:00:00Z');

async function card(
  runs: ReturnType<typeof run>[],
  files: Record<string, string | null>,
  over: Record<string, unknown> = {}
) {
  const dir = tmp();
  writeFileSync(
    join(dir, 'incident.json'),
    JSON.stringify({
      schema: 'ceviora-incident/1',
      id: 'test-incident',
      title: 'T',
      kind: 'action',
      period: { start: '2025-03-14T00:00:00Z', end: '2025-03-15T00:00:00Z' },
      match: {
        action: { repo: 'tj-actions/changed-files', mutableRefsAffected: true },
      },
      variants: {
        readsRunnerMemory: false,
        wiper: false,
        selfPropagating: false,
      },
      steps: [{ text: 'Revoke' }],
      sources: [{ url: 'https://example.com/a', retrievedAt: '2026-11-14' }],
    })
  );
  writeFileSync(
    join(dir, 'c.json'),
    JSON.stringify(collection(runs, files, over))
  );
  let out = '';
  const code = await main(
    [
      'card',
      '--incident',
      join(dir, 'incident.json'),
      '--collection',
      join(dir, 'c.json'),
      '--out',
      join(dir, 'card'),
    ],
    {},
    { stdout: (s: string) => (out += s), stderr: () => {}, nowMs: () => NOW }
  );
  return { code, out, dir };
}

describe('exit codes', () => {
  it('0: complete, and the first line says so', async () => {
    const { code, out, dir } = await card([run(1)], wfFile(WF_TEXT));
    expect(code).toBe(0);
    expect(out).toMatch(/^card complete: 1 affected, 0 to check by hand/);
    expect(
      JSON.parse(readFileSync(join(dir, 'card.json'), 'utf8')).status
    ).toBe('complete');
  });

  it('3: complete, but a run needs a check by hand; the output does not say "complete"', async () => {
    const { code, out, dir } = await card(
      [run(1), run(2, { headSha: SHA2 })], // run 2's workflow was never collected
      wfFile(WF_TEXT)
    );
    expect(code).toBe(3);
    expect(out).toMatch(/^card needs-review: 1 affected, 1 to check by hand/);
    expect(out).not.toMatch(/complete/);
    expect(readFileSync(join(dir, 'card.txt'), 'utf8')).toMatch(/NEEDS REVIEW/);
  });

  it('2: incomplete (collection stopped)', async () => {
    const { code, out } = await card([run(1)], wfFile(WF_TEXT), {
      complete: false,
      errors: ['GET /actions/runs answered 500'],
    });
    expect(code).toBe(2);
    expect(out).toMatch(/^card incomplete/);
  });

  it('2: another incident, or no older run (retention)', async () => {
    expect(
      (await card([run(1)], wfFile(WF_TEXT), { incidentId: 'other' })).code
    ).toBe(2);
    expect(
      (
        await card([run(1)], wfFile(WF_TEXT), {
          retention: { olderRunFound: false },
        })
      ).code
    ).toBe(2);
  });

  it('2: a definition that is partial, even when nothing was found', async () => {
    const dir = tmp();
    writeFileSync(
      join(dir, 'i.json'),
      JSON.stringify({
        schema: 'ceviora-incident/1',
        id: 'test-incident',
        title: 'T',
        kind: 'npm-campaign',
        period: { start: '2025-03-14T00:00:00Z', end: '2025-03-15T00:00:00Z' },
        match: { partial: true, npm: ['keyv@6.0.0'] },
        variants: {
          readsRunnerMemory: false,
          wiper: false,
          selfPropagating: false,
        },
        steps: [{ text: 'Revoke' }],
        sources: [{ url: 'https://example.com/a', retrievedAt: '2026-11-14' }],
      })
    );
    writeFileSync(join(dir, 'c.json'), JSON.stringify(collection([], {})));
    let out = '';
    const code = await main(
      [
        'card',
        '--incident',
        join(dir, 'i.json'),
        '--collection',
        join(dir, 'c.json'),
        '--stdout',
      ],
      {},
      { stdout: (s: string) => (out += s), stderr: () => {}, nowMs: () => NOW }
    );
    expect(code).toBe(2);
    expect(out.split('\n')[0]).toMatch(/^DEFINITION IS PARTIAL/);
  });

  it('2: wrong usage', async () => {
    const err = vi.fn();
    expect(await main(['card'], {}, { stdout: () => {}, stderr: err })).toBe(2);
    expect(err.mock.calls[0][0]).toMatch(/--incident is required/);
  });

  const shipped = readdirSync(resolve('cli/incidents'))
    .filter(f => f.endsWith('.json'))
    .map(f =>
      JSON.parse(readFileSync(join(resolve('cli/incidents'), f), 'utf8'))
    );
  const partial = shipped.filter(d => d.match?.partial === true);

  it.each(partial.map(d => [d.id, d]))(
    'the partial definition %s gives exit 2 until it is completed',
    async (id, d) => {
      const dir = tmp();
      const start = new Date(
        Date.parse(d.period.start) - 30 * 86_400_000
      ).toISOString();
      writeFileSync(
        join(dir, 'c.json'),
        JSON.stringify({
          ...collection([], {}),
          incidentId: id,
          period: d.period,
          window: { start, end: d.period.end },
          collectedAt: '2026-11-14T00:00:00.000Z',
        })
      );
      const code = await main(
        [
          'card',
          '--incident',
          id,
          '--collection',
          join(dir, 'c.json'),
          '--stdout',
        ],
        {},
        { stdout: () => {}, stderr: () => {}, nowMs: () => NOW }
      );
      expect(code).toBe(2);
    }
  );
});

describe('arguments', () => {
  it('--until must be an ISO 8601 UTC time', () => {
    expect(
      parseArgs([
        'collect',
        '--incident',
        'x',
        '--until',
        '2025-03-16T00:00:00Z',
      ]).until
    ).toBe('2025-03-16T00:00:00Z');
    for (const bad of [
      '2025-03-16',
      'tomorrow',
      '2025-03-16T00:00:00+09:00',
      '2025-13-45T00:00:00Z',
    ]) {
      expect(() =>
        parseArgs(['collect', '--incident', 'x', '--until', bad])
      ).toThrow(/--until/);
    }
  });

  it('an id names a shipped definition; anything with a dot or a slash is a path', () => {
    expect(resolveIncidentPath('tj-actions-changed-files-2025-03')).toBe(
      resolve('cli/incidents/tj-actions-changed-files-2025-03.json')
    );
    expect(resolveIncidentPath('./x.json')).toBe('./x.json');
    expect(resolveIncidentPath('../x')).toBe('../x');
    expect(resolveIncidentPath('/abs/x.json')).toBe('/abs/x.json');
    expect(resolveIncidentPath('Upper')).toBe('Upper');
  });

  it('--help goes to the real standard output', async () => {
    const write = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);
    try {
      expect(await main(['--help'])).toBe(0);
      expect(String(write.mock.calls[0][0])).toMatch(/Usage:/);
    } finally {
      write.mockRestore();
    }
  });

  it('an unknown id is a usage error', async () => {
    const err = vi.fn();
    expect(
      await main(
        ['card', '--incident', 'no-such-incident', '--collection', 'x'],
        {},
        { stdout: () => {}, stderr: err }
      )
    ).toBe(2);
    expect(err).toHaveBeenCalled();
  });
});

describe('writing files', () => {
  it('writes mode 0600 and replaces an existing file', () => {
    const dir = tmp();
    const file = join(dir, 'out.json');
    safeWrite(file, 'one');
    safeWrite(file, 'two');
    expect(readFileSync(file, 'utf8')).toBe('two');
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('never writes through a symbolic link: exit 2, and the target is untouched', async () => {
    const dir = tmp();
    const target = join(dir, 'target.txt');
    writeFileSync(target, 'precious');
    symlinkSync(target, join(dir, 'card.json'));
    writeFileSync(
      join(dir, 'i.json'),
      JSON.stringify({
        schema: 'ceviora-incident/1',
        id: 'test-incident',
        title: 'T',
        kind: 'action',
        period: { start: '2025-03-14T00:00:00Z', end: '2025-03-15T00:00:00Z' },
        match: { action: { repo: 'a/b', mutableRefsAffected: true } },
        variants: {
          readsRunnerMemory: false,
          wiper: false,
          selfPropagating: false,
        },
        steps: [{ text: 'Revoke' }],
        sources: [{ url: 'https://example.com/a', retrievedAt: '2026-11-14' }],
      })
    );
    writeFileSync(join(dir, 'c.json'), JSON.stringify(collection([], {})));
    const err = vi.fn();
    const code = await main(
      [
        'card',
        '--incident',
        join(dir, 'i.json'),
        '--collection',
        join(dir, 'c.json'),
        '--out',
        join(dir, 'card'),
      ],
      {},
      { stdout: () => {}, stderr: err, nowMs: () => NOW }
    );
    expect(code).toBe(2);
    expect(readFileSync(target, 'utf8')).toBe('precious');
    expect(err.mock.calls[0][0]).toMatch(/could not write/);
    expect(existsSync(join(dir, 'card.txt'))).toBe(false);
  });

  it('a write that fails is exit 2 for collect too', async () => {
    const err = vi.fn();
    const code = await main(
      [
        'collect',
        '--incident',
        'tj-actions-changed-files-2025-03',
        '--repo',
        'o/r',
        '--out',
        '/nonexistent-dir/c.json',
      ],
      { GITHUB_TOKEN: 'x' },
      {
        stdout: () => {},
        stderr: err,
        fetchImpl: async () => new Response('{}', { status: 500 }),
        sleep: async () => {},
        nowMs: () => NOW,
      }
    );
    expect(code).toBe(2);
    expect(err.mock.calls.some(c => /could not write/.test(c[0]))).toBe(true);
  });
});

describe('collect --resume', () => {
  const ID = 'tj-actions-changed-files-2025-03';
  const collectArgs = (out: string, extra: string[] = []) => [
    'collect',
    '--incident',
    ID,
    '--repo',
    'o/r',
    '--out',
    out,
    ...extra,
  ];
  const okFetch = async (input: string | URL) => {
    const url = new URL(String(input));
    if (url.pathname === '/repos/o/r')
      return new Response(
        JSON.stringify({
          visibility: 'private',
          created_at: '2020-01-01T00:00:00Z',
        })
      );
    return new Response(JSON.stringify({ total_count: 0, workflow_runs: [] }));
  };
  const deps = (fetchImpl: unknown) => ({
    stdout: () => {},
    stderr: () => {},
    fetchImpl: fetchImpl as typeof fetch,
    sleep: async () => {},
    nowMs: () => Date.parse('2026-11-14T00:00:00Z'),
  });

  it('continues a collection that stopped, and records that it was resumed', async () => {
    const dir = tmp();
    const file = join(dir, 'c.json');
    const stopped = await main(
      collectArgs(file),
      { GITHUB_TOKEN: 'x' },
      deps(async () => new Response('{}', { status: 500 }))
    );
    expect(stopped).toBe(2);
    expect(JSON.parse(readFileSync(file, 'utf8')).complete).toBe(false);

    const done = await main(
      collectArgs(join(dir, 'd.json'), ['--resume', file]),
      { GITHUB_TOKEN: 'x' },
      deps(okFetch)
    );
    expect(done).toBe(0);
    const written = JSON.parse(readFileSync(join(dir, 'd.json'), 'utf8'));
    expect(written.complete).toBe(true);
    expect(written.resumed).toEqual({ collectedAt: expect.any(String) });
    expect(JSON.parse(readFileSync(file, 'utf8')).complete).toBe(false); // the stopped file is left as it was
  });

  it.each([
    ['another incident', (c: any) => (c.incidentId = 'other')],
    ['another repository', (c: any) => (c.repository = 'x/y')],
    ['another period', (c: any) => (c.period.end = '2025-03-20T00:00:00Z')],
  ])(
    'refuses a collection of %s: exit 2, nothing fetched, and the file is not overwritten even when --out names it',
    async (_n, mutate) => {
      const dir = tmp();
      const file = join(dir, 'c.json');
      await main(
        collectArgs(file),
        { GITHUB_TOKEN: 'x' },
        deps(async () => new Response('{}', { status: 500 }))
      );
      const c = JSON.parse(readFileSync(file, 'utf8'));
      mutate(c);
      writeFileSync(file, JSON.stringify(c));
      const before = readFileSync(file, 'utf8');
      const fetchImpl = vi.fn(okFetch);
      const err = vi.fn();
      const code = await main(
        collectArgs(file, ['--resume', file]),
        { GITHUB_TOKEN: 'x' },
        { ...deps(fetchImpl), stderr: err }
      );
      expect(code).toBe(2);
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(err.mock.calls[0][0]).toMatch(
        /--resume: the collection is for another/
      );
      expect(readFileSync(file, 'utf8')).toBe(before);
    }
  );

  it('refuses a file that is not JSON or does not exist', async () => {
    const dir = tmp();
    writeFileSync(join(dir, 'bad.json'), '{not json');
    const err = vi.fn();
    expect(
      await main(
        collectArgs(join(dir, 'o.json'), ['--resume', join(dir, 'bad.json')]),
        { GITHUB_TOKEN: 'x' },
        { ...deps(okFetch), stderr: err }
      )
    ).toBe(2);
    expect(err.mock.calls[0][0]).toMatch(/not valid JSON/);
    expect(
      await main(
        collectArgs(join(dir, 'o.json'), [
          '--resume',
          join(dir, 'missing.json'),
        ]),
        { GITHUB_TOKEN: 'x' },
        deps(okFetch)
      )
    ).toBe(2);
    expect(existsSync(join(dir, 'o.json'))).toBe(false);
  });

  it('refuses a --resume file that the default output would overwrite, unless --out names it', async () => {
    const err = vi.fn();
    const fetchImpl = vi.fn(okFetch);
    const code = await main(
      [
        'collect',
        '--incident',
        ID,
        '--repo',
        'o/r',
        '--resume',
        'collection.json',
      ],
      { GITHUB_TOKEN: 'x' },
      { ...deps(fetchImpl), stderr: err }
    );
    expect(code).toBe(2);
    expect(err.mock.calls[0][0]).toMatch(
      /would overwrite the file being resumed/
    );
    expect(fetchImpl).not.toHaveBeenCalled();
    // named on purpose: the check passes (the file does not exist here, which is another error)
    const named = vi.fn();
    await main(
      [
        'collect',
        '--incident',
        ID,
        '--repo',
        'o/r',
        '--resume',
        'collection.json',
        '--out',
        'collection.json',
      ],
      { GITHUB_TOKEN: 'x' },
      { ...deps(fetchImpl), stderr: named }
    );
    expect(String(named.mock.calls[0]?.[0])).not.toMatch(/would overwrite/);
  });

  it('--resume takes a value', () => {
    expect(() => parseArgs(['collect', '--incident', 'x', '--resume'])).toThrow(
      /needs a value/
    );
  });
});

describe('control characters', () => {
  const base = () =>
    JSON.parse(
      JSON.stringify({
        schema: 'ceviora-incident/1',
        id: 'x',
        title: 'T',
        kind: 'action',
        period: { start: '2025-03-14T00:00:00Z', end: '2025-03-15T00:00:00Z' },
        match: { action: { repo: 'a/b', mutableRefsAffected: true } },
        variants: {
          readsRunnerMemory: false,
          wiper: false,
          selfPropagating: false,
        },
        steps: [{ text: 'Revoke' }],
        sources: [{ url: 'https://example.com/a', retrievedAt: '2026-11-14' }],
      })
    );

  it.each([
    ['title', (d: any) => (d.title = 'a\u001b[31mred')],
    ['step text', (d: any) => (d.steps[0].text = 'a\nb')],
    ['step text (C1)', (d: any) => (d.steps[0].text = 'a\u009bb')],
    ['unverified', (d: any) => (d.unverified = ['a\u0007'])],
    [
      'a secret pattern',
      (d: any) => {
        d.kind = 'vendor';
        d.match = { secretNames: ['A\u0000'] };
      },
    ],
  ])('a definition with one in its %s is rejected', (_n, mutate) => {
    const d = base();
    mutate(d);
    expect(() => validateIncident(d)).toThrow(IncidentError);
  });

  it('error output has no control characters but a newline', async () => {
    let err = '';
    const dir = tmp();
    writeFileSync(join(dir, 'bad.json'), '{"title":"\u001b[2J"}');
    await main(
      ['card', '--incident', join(dir, 'bad.json'), '--collection', 'x'],
      {},
      { stdout: () => {}, stderr: (s: string) => (err += s) }
    );
    expect(err).toMatch(/invalid definition/);
    expect(err).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
  });
});

describe('advisories', () => {
  const base = () =>
    JSON.parse(
      JSON.stringify({
        schema: 'ceviora-incident/1',
        id: 'x',
        title: 'T',
        kind: 'action',
        period: { start: '2025-03-14T00:00:00Z', end: '2025-03-15T00:00:00Z' },
        match: { action: { repo: 'a/b', mutableRefsAffected: true } },
        variants: {
          readsRunnerMemory: false,
          wiper: false,
          selfPropagating: false,
        },
        steps: [{ text: 'Revoke' }],
        sources: [{ url: 'https://example.com/a', retrievedAt: '2026-11-14' }],
      })
    );

  it('accepts GHSA, CVE, MAL, OSV and GMS ids, and defaults to none', () => {
    expect(validateIncident(base()).advisories).toEqual([]);
    const d = base();
    d.advisories = [
      'GHSA-mrrh-fwg8-r2c3',
      'CVE-2025-30066',
      'MAL-2026-11524',
      'GMS-2025-248',
    ];
    expect(validateIncident(d).advisories).toHaveLength(4);
  });

  it('match.partial must be a boolean', () => {
    const d = base();
    d.kind = 'npm-campaign';
    d.match = { npm: ['keyv@6.0.0'], partial: 'true' };
    expect(() => validateIncident(d)).toThrow(/match.partial/);
    d.match.partial = true;
    expect(validateIncident(d).match.partial).toBe(true);
  });

  it.each([[[]], [['nope']], [['GHSA-123']], ['GHSA-mrrh-fwg8-r2c3']])(
    'rejects %j',
    value => {
      const d = base();
      d.advisories = value;
      expect(() => validateIncident(d)).toThrow(IncidentError);
    }
  );

  it('the shipped definitions name their advisories where one exists', () => {
    const read = (f: string) =>
      JSON.parse(readFileSync(join(resolve('cli/incidents'), f), 'utf8'));
    expect(read('tj-actions-changed-files-2025-03.json').advisories).toContain(
      'GHSA-mrrh-fwg8-r2c3'
    );
  });
});

describe('the built bundle runs', () => {
  it('--help, and a card from files, with no node_modules', async () => {
    const out = tmp();
    const files = await buildCli({ outdir: join(out, 'dist') });
    expect(Object.keys(files).sort()).toEqual([
      'ceviora-replay',
      'ceviora-workflows',
    ]);
    const bundle = files['ceviora-replay'];
    const help = spawnSync(process.execPath, [bundle, '--help'], {
      encoding: 'utf8',
      cwd: out,
    });
    expect(help.status).toBe(0);
    expect(help.stdout).toMatch(/Usage:/);

    writeFileSync(
      join(out, 'i.json'),
      JSON.stringify({
        schema: 'ceviora-incident/1',
        id: 'test-incident',
        title: 'T',
        kind: 'action',
        period: { start: '2025-03-14T00:00:00Z', end: '2025-03-15T00:00:00Z' },
        match: {
          action: {
            repo: 'tj-actions/changed-files',
            mutableRefsAffected: true,
          },
        },
        variants: {
          readsRunnerMemory: false,
          wiper: false,
          selfPropagating: false,
        },
        steps: [{ text: 'Revoke' }],
        sources: [{ url: 'https://example.com/a', retrievedAt: '2026-11-14' }],
      })
    );
    writeFileSync(
      join(out, 'c.json'),
      JSON.stringify(
        collection([run(1)], { [`${SHA}:.github/workflows/ci.yml`]: WF_TEXT })
      )
    );
    const result = spawnSync(
      process.execPath,
      [
        bundle,
        'card',
        '--incident',
        join(out, 'i.json'),
        '--collection',
        join(out, 'c.json'),
        '--out',
        join(out, 'card'),
      ],
      { encoding: 'utf8', cwd: out, env: { PATH: process.env.PATH } }
    );
    expect(result.status, result.stderr).toBe(0);
    expect(
      JSON.parse(readFileSync(join(out, 'card.json'), 'utf8')).runs[0].status
    ).toBe('affected');
    // YAML was parsed by the bundled yaml: the workflow's secret name is in the card
    expect(readFileSync(join(out, 'card.txt'), 'utf8')).toContain('K');
  }, 60_000);
});
