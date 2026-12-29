// Where a package comes from (ADR-0033 section 2) in the CLI: the graph of a lockfile against a plain search, what is
// not sent, circles, the size of the request, and what a person reads.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  MAX_REQUEST_BYTES,
  buildRequest,
  main,
  parseArgs,
} from '@/cli/ceviora-check.mjs';
import {
  parseCargoLock,
  parsePoetryLock,
  parseUvLock,
} from '@/cli/lib/lockfile.mjs';
import { MAX_ORIGINS, withOrigins as withPaths } from '@/cli/lib/origins.mjs';
import { parseYarnLockForCheck } from '@/cli/lib/yarn-lockfile.mjs';
import { MAX_BODY_BYTES } from '@/app/lib/supply-chain/contract';
import {
  MAX_ORIGINS as SERVER_MAX_ORIGINS,
  withOrigins,
} from '@/app/lib/supply-chain/origins';
import {
  dep,
  poetryLock,
  reg,
  root,
  uvLock,
} from '../../fixtures/python-lockfiles/builders';
import { tempDir } from './temp-dirs';

// CPU time of this thread in ms: a busy machine stretches it far less than the wall clock
const cpuMsSince = (start: NodeJS.CpuUsage) => {
  const used = process.threadCpuUsage(start);
  return (used.user + used.system) / 1000;
};

const CRATES = 'registry+https://github.com/rust-lang/crates.io-index';
const crate = (
  name: string,
  dependencies: string[] = [],
  source: string | null = CRATES
) =>
  [
    '[[package]]',
    `name = "${name}"`,
    'version = "1.0.0"',
    ...(source === null ? [] : [`source = "${source}"`]),
    ...(source === CRATES ? [`checksum = "${'a'.repeat(64)}"`] : []),
    ...(dependencies.length > 0
      ? [`dependencies = [${dependencies.map(d => `"${d}"`).join(', ')}]`]
      : []),
    '',
  ].join('\n');
const cargo = (...packages: string[]) =>
  `version = 4\n\n${packages.join('\n')}`;

interface Read {
  components: { name: string; version: string; direct: boolean }[];
  paths?: { via: number[][]; more: number[] };
}
/** `{package: 'a b +'}`: the origins by name, and `+` when there are more. */
const origins = (r: Read) =>
  r.paths &&
  Object.fromEntries(
    r.paths.via.map(([at, ...from]) => [
      r.components[at!]!.name,
      [
        ...from.map(o => r.components[o]!.name),
        ...(r.paths!.more.includes(at!) ? ['+'] : []),
      ].join(' '),
    ])
  );

describe('where the crates of a Cargo.lock come from', () => {
  it('names the direct dependencies that lead to each one', () => {
    expect(
      origins(
        parseCargoLock(
          cargo(
            crate('app', ['sha2', 'serde'], null),
            crate('digest', ['typenum']),
            crate('serde'),
            crate('sha2', ['digest']),
            crate('typenum')
          )
        )
      )
    ).toEqual({ digest: 'sha2', typenum: 'sha2' });
  });

  it('names three at most, in order, and says that there are more', () => {
    const names = ['a', 'b', 'c', 'd', 'e'];
    const lock = (n: number) =>
      cargo(
        crate('app', names.slice(0, n), null),
        ...names.slice(0, n).map(name => crate(name, ['z'])),
        crate('z')
      );
    expect(origins(parseCargoLock(lock(3)))).toEqual({ z: 'a b c' });
    expect(origins(parseCargoLock(lock(4)))).toEqual({ z: 'a b c +' });
    expect(origins(parseCargoLock(lock(5)))).toEqual({ z: 'a b c +' });
  });

  it('counts the versions of one direct dependency as one', () => {
    const lock = (versions: number, others: string[] = []) => {
      const all = Array.from({ length: versions }, (_, i) => `${i + 1}.0.0`);
      const at = (v: string) =>
        crate('eslint', ['minimatch']).replace(
          'version = "1.0.0"',
          `version = "${v}"`
        );
      return cargo(
        crate(
          'app',
          [
            ...all.map(v => (versions > 1 ? `eslint ${v}` : 'eslint')),
            ...others,
          ],
          null
        ),
        ...all.map(at),
        crate('minimatch', ['brace']),
        crate('brace'),
        ...others.map(o => crate(o, ['minimatch']))
      );
    };
    // what is stored, by the names
    const names = (text: string) => {
      const r = parseCargoLock(text) as Read & { paths: unknown };
      const kept = withOrigins(r.components as never, r.paths);
      expect(kept.dropped).toBe(false);
      const c = kept.components.find(x => x.name === 'brace')!;
      return [c.originState, ...c.origins!];
    };
    for (const n of [1, 2, 3, 4, 5])
      expect(names(lock(n))).toEqual([1, 'eslint']);
    expect(names(lock(4, ['nyc', 'zed']))).toEqual([1, 'eslint', 'nyc', 'zed']);
    expect(names(lock(4, ['a', 'nyc', 'zed']))).toEqual([
      2,
      'a',
      'eslint',
      'nyc',
    ]);
  });

  it('a dependency that is not sent is followed, never named, and leaves "more"', () => {
    const git = 'git+https://example.test/secret-crate#0123456';
    const r = parseCargoLock(
      cargo(
        crate('app', ['a', 'secret-crate'], null),
        crate('a', ['both']),
        crate('both'),
        crate('hidden'),
        crate('secret-crate', ['both', 'hidden'], git)
      )
    );
    // `hidden` comes in only through it: recorded, with no origin
    expect(origins(r)).toEqual({ both: 'a +' });
    expect(JSON.stringify(r)).not.toContain('secret');
  });

  it('a transitive dependency that is not sent is passed through', () => {
    const git = 'git+https://example.test/m#0123456';
    expect(
      origins(
        parseCargoLock(
          cargo(
            crate('app', ['a'], null),
            crate('a', ['m']),
            crate('m', ['z'], git),
            crate('z')
          )
        )
      )
    ).toEqual({ z: 'a' });
  });

  it('a package of the project itself is not an origin nor a reason for "more"', () => {
    expect(
      origins(
        parseCargoLock(
          cargo(
            crate('app', ['lib', 'a'], null),
            crate('lib', ['a'], null),
            crate('a', ['z']),
            crate('z')
          )
        )
      )
    ).toEqual({ z: 'a' });
  });

  it('a replaced crate leads to its replacement', () => {
    const replacement = 'git+https://example.test/fork?rev=0123456#0123456';
    const lock = cargo(
      crate('app', ['a'], null),
      crate('a', [`old 1.0.0 (${CRATES})`]),
      crate('old').replace(
        /checksum.*\n/,
        `replace = "old 1.0.0 (${replacement.replace(/#.*/, '')})"\n`
      ),
      crate('old', ['z'], replacement),
      crate('z')
    );
    expect(origins(parseCargoLock(lock))).toEqual({ z: 'a' });
  });

  it('ends on a circle', () => {
    expect(
      origins(
        parseCargoLock(
          cargo(
            crate('app', ['a'], null),
            crate('a', ['x']),
            crate('x', ['y']),
            crate('y', ['x', 'a'])
          )
        )
      )
    ).toEqual({ x: 'a', y: 'a' });
  });

  it.each([
    ['no direct package is known', [crate('a', ['b']), crate('b')]],
    ['all are direct', [crate('app', ['a'], null), crate('a')]],
    [
      'a dependency names no entry',
      [crate('app', ['a'], null), crate('a', ['gone', 'b']), crate('b')],
    ],
  ])('says nothing when %s', (_, packages) => {
    expect(parseCargoLock(cargo(...packages)).paths).toBeUndefined();
  });
});

describe('the other lockfiles', () => {
  it('uv.lock: through extras too, and not through the dev group of a dependency', () => {
    const lock = uvLock([
      reg('anyio', '4.0.0', [dep('idna')]),
      reg('idna', '3.7'),
      reg('pytest', '8.0.0', [dep('pluggy')]),
      reg('pluggy', '1.0.0'),
      root({ dependencies: [dep('anyio')], dev: { dev: [dep('pytest')] } }),
    ]);
    expect(origins(parseUvLock(lock))).toEqual({
      idna: 'anyio',
      pluggy: 'pytest',
    });
  });

  it('yarn 3 and 4: by the entry the range names', () => {
    for (const name of ['yarn-3.8.7', 'yarn-4.19.0']) {
      const text = readFileSync(
        join(process.cwd(), `tests/fixtures/yarn-lockfiles/${name}.lock`),
        'utf8'
      );
      const got = origins(parseYarnLockForCheck(text))!;
      expect(got['is-number']).toBe('is-odd');
      expect(got['tinyglobby']).toBe('fsevents');
      expect(Object.keys(got)).toHaveLength(16);
    }
  });

  it('uv.lock: a member that another member asks for is not an origin', () => {
    const lock = uvLock(
      [
        reg('anyio', '4.0.0', [dep('idna')]),
        reg('idna', '3.7'),
        root({ dependencies: [dep('lib')] }),
        root({
          name: 'lib',
          source: '{ editable = "libs/lib" }',
          dependencies: [dep('anyio')],
        }),
      ],
      { manifest: '[manifest]\nmembers = ["app", "lib"]' }
    );
    expect(origins(parseUvLock(lock))).toEqual({ idna: 'anyio' });
  });

  const berry = (...entries: [string, string, Record<string, string>][]) =>
    [
      '__metadata:',
      '  version: 10',
      '  cacheKey: 10c0',
      '',
      ...entries.flatMap(([key, version, dependencies]) => [
        `"${key}":`,
        `  version: ${version}`,
        `  resolution: "${key.includes('workspace:') ? key : key.replace(/npm:.*/, `npm:${version}`)}"`,
        ...(Object.keys(dependencies).length > 0
          ? [
              '  dependencies:',
              ...Object.entries(dependencies).map(
                ([name, range]) => `    ${name}: "${range}"`
              ),
            ]
          : []),
        '  languageName: node',
        '  linkType: hard',
        '',
      ]),
    ].join('\n');

  it('yarn 4: a member that another member asks for is not an origin', () => {
    const lock = berry(
      ['a@npm:^1.0.0', '1.0.0', { z: 'npm:^1.0.0' }],
      ['app@workspace:.', '0.0.0-use.local', { lib: 'workspace:lib' }],
      ['lib@workspace:lib', '0.0.0-use.local', { a: 'npm:^1.0.0' }],
      ['z@npm:^1.0.0', '1.0.0', {}]
    );
    expect(origins(parseYarnLockForCheck(lock))).toEqual({ z: 'a' });
  });

  it('yarn 4: nothing is said when a package asks for one with no entry', () => {
    const lock = (dependencies: Record<string, string>) =>
      parseYarnLockForCheck(
        berry(
          ['a@npm:^1.0.0', '1.0.0', dependencies],
          ['app@workspace:.', '0.0.0-use.local', { a: 'npm:^1.0.0' }],
          ['z@npm:^1.0.0', '1.0.0', {}]
        )
      ) as Read;
    expect(origins(lock({ z: 'npm:^1.0.0' }))).toEqual({ z: 'a' });
    const broken = lock({ gone: 'npm:^1.0.0', z: 'npm:^1.0.0' });
    expect(broken.paths).toBeUndefined();
    expect(broken.components).toEqual(lock({ z: 'npm:^1.0.0' }).components);
  });

  it.each(['patches-yarn-3.8.7', 'patches-yarn-4.19.0'])(
    '%s: a patched direct dependency is an origin like any other',
    name => {
      const got = parseYarnLockForCheck(
        readFileSync(
          join(process.cwd(), `tests/fixtures/yarn-lockfiles/${name}.lock`),
          'utf8'
        )
      ) as Read;
      expect(origins(got)!['node-gyp']).toBe('fsevents');
      expect(got.paths!.via).toHaveLength(
        got.components.filter(c => !c.direct).length
      );
      expect(got.paths!.more).toEqual([]);
    }
  );

  it('poetry.lock and yarn 1 say nothing', () => {
    expect(
      parsePoetryLock(poetryLock([{ name: 'a', version: '1.0' }])).paths
    ).toBeUndefined();
    const v1 = readFileSync(
      join(process.cwd(), 'tests/fixtures/yarn-lockfiles/yarn-1.22.22.lock'),
      'utf8'
    );
    expect(parseYarnLockForCheck(v1).paths).toBeUndefined();
  });
});

describe('against a plain search from every direct dependency', () => {
  // A small generator with a fixed seed: the same graphs on every run
  let seed = 7;
  const random = (n: number) => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    return seed % n;
  };

  it('agrees on 300 random graphs with circles and unsent packages', () => {
    for (let run = 0; run < 300; run++) {
      const n = 3 + random(14);
      const name = (i: number) => `p${String(i).padStart(2, '0')}`;
      const next = Array.from({ length: n }, () =>
        [...new Set(Array.from({ length: random(4) }, () => random(n)))].map(
          name
        )
      );
      const unsent = Array.from({ length: n }, () => random(5) === 0);
      const direct = new Set(
        Array.from({ length: 1 + random(6) }, () => random(n))
      );
      const lock = cargo(
        crate('app', [...direct].map(name), null),
        ...next.map((d, i) =>
          crate(
            name(i),
            d,
            unsent[i] ? `git+https://example.test/${name(i)}#0` : CRATES
          )
        )
      );
      const reach = (from: number) => {
        const seen = new Set([from]);
        for (const at of seen)
          for (const d of next[at]!) seen.add(Number(d.slice(1)));
        return seen;
      };
      const wanted: Record<string, string> = {};
      for (let i = 0; i < n; i++) {
        if (unsent[i] || direct.has(i)) continue;
        const all = [...direct]
          .sort((a, b) => a - b)
          .filter(d => reach(d).has(i));
        const sent = all.filter(d => !unsent[d]);
        if (sent.length === 0) continue;
        wanted[name(i)] = [
          ...sent.slice(0, MAX_ORIGINS).map(name),
          ...(sent.length > MAX_ORIGINS || sent.length < all.length
            ? ['+']
            : []),
        ].join(' ');
      }
      const r: Read = parseCargoLock(lock);
      expect(origins(r) ?? {}).toEqual(wanted);
      // and the server takes it
      if (r.paths)
        expect(withOrigins(r.components as never, r.paths).dropped).toBe(false);
    }
  });

  it('takes linear time when everything depends on everything of the next layer', () => {
    const layer = (l: number) =>
      Array.from({ length: 60 }, (_, i) => `l${l}p${i}`);
    const lock = cargo(
      crate('app', layer(0), null),
      ...Array.from({ length: 40 }, (_, l) =>
        layer(l).map(n => crate(n, l < 39 ? layer(l + 1) : []))
      ).flat()
    );
    const started = process.threadCpuUsage();
    const r: Read = parseCargoLock(lock);
    expect(cpuMsSince(started)).toBeLessThan(4_000);
    expect(r.paths!.via).toHaveLength(39 * 60);
    expect(r.paths!.more).toHaveLength(39 * 60);
  });
});

describe('ceviora-check', () => {
  const LOCK = cargo(
    crate('app', ['a', 'b_b', 'c', 'd'], null),
    crate('a', ['deep_one']),
    crate('b_b', ['deep_one']),
    crate('c', ['deep_one']),
    crate('d', ['deep_one']),
    crate('deep_one')
  );
  const project = (lock: string) => {
    const dir = tempDir('ceviora-origins-');
    mkdirSync(join(dir, 'home'));
    writeFileSync(join(dir, 'Cargo.lock'), lock);
    return dir;
  };

  it('keeps the numbers the server has', () => {
    expect(MAX_ORIGINS).toBe(SERVER_MAX_ORIGINS);
    expect(MAX_REQUEST_BYTES).toBe(MAX_BODY_BYTES);
  });

  it('leaves the origins out, and says so, only when they make the request too large', () => {
    const many = (n: number) =>
      cargo(
        crate('app', ['a'], null),
        crate(
          'a',
          Array.from({ length: n }, (_, i) => `package-with-a-name-${i}`)
        ),
        ...Array.from({ length: n }, (_, i) =>
          crate(`package-with-a-name-${i}`)
        )
      );
    const build = (n: number) => {
      const warn = vi.fn();
      const dir = project(many(n));
      const body = buildRequest(
        parseArgs(['--ref', 'main'], {}),
        dir,
        { CARGO_HOME: join(dir, 'home') },
        warn
      );
      return { body, warned: warn.mock.calls.flat().join() };
    };
    const small = build(100);
    expect(small.body.paths!.via).toHaveLength(100);
    expect(small.warned).toBe('');
    const large = build(18_500);
    expect(large.body.paths).toBeUndefined();
    expect(large.body.components).toHaveLength(18_501);
    expect(large.warned).toMatch(/too large to also send/);
    expect(Buffer.byteLength(JSON.stringify(large.body))).toBeLessThanOrEqual(
      MAX_BODY_BYTES
    );
  });

  it('an error in working them out leaves them out, and the packages stay', () => {
    const result = { components: [{ name: 'a', direct: true }], skipped: {} };
    expect(
      withPaths(result as never, () => {
        throw new TypeError('a shape nobody thought of');
      })
    ).toEqual({ ...result, originsFailed: true });
    expect(withPaths(result as never, () => null)).toEqual(result);
  });

  it('says where a package comes from in the log and in the Issue, by the spelling of the lockfile', async () => {
    const dir = project(LOCK);
    const out = join(dir, 'findings.json');
    const finding = (name: string, direct: boolean, isMalicious: boolean) => ({
      advisoryId: `RUSTSEC-2026-000${Number(isMalicious)}`,
      isMalicious,
      summary: null,
      aliases: [],
      ecosystem: 'crates.io',
      name,
      version: '1.0.0',
      direct,
      dev: false,
      reason: 'semver-range',
    });
    const verdict = (isMalicious: boolean) => ({
      status: isMalicious ? 'compromised' : 'vulnerable',
      contractVersion: 1,
      fail: true,
      malicious: Number(isMalicious),
      vulnerable: Number(!isMalicious),
      unknown: 0,
      findings: [
        finding('deep-one', false, isMalicious),
        finding('a', true, isMalicious),
      ],
      dataSyncedAt: null,
    });
    const run = async (isMalicious: boolean) => {
      let log = '';
      const stdout = vi
        .spyOn(process.stdout, 'write')
        .mockImplementation(text => {
          log += String(text);
          return true;
        });
      await main(
        [
          '--ref',
          'main',
          '--lockfile',
          join(dir, 'Cargo.lock'),
          '--findings-out',
          out,
        ],
        {
          CEVIORA_URL: 'https://ceviora.example',
          CEVIORA_TOKEN: 't',
          CARGO_HOME: join(dir, 'home'),
        },
        async () =>
          new Response(JSON.stringify(verdict(isMalicious)), { status: 200 })
      );
      stdout.mockRestore();
      return { log, bodies: JSON.parse(readFileSync(out, 'utf8')) };
    };
    for (const isMalicious of [true, false]) {
      const { log, bodies } = await run(isMalicious);
      expect(log).toContain(
        `deep_one@1.0.0  RUSTSEC-2026-000${Number(isMalicious)}  (via a, b_b, c and others)\n`
      );
      expect(bodies[0].body.split('\n')).toContain(
        'Path: via a, b_b, c and others'
      );
      expect(bodies[1].body).not.toContain('Path:');
    }
  });
});
