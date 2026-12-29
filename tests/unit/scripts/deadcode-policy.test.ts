// @vitest-environment node
/** PR-K: the knip ratchet compares issue identities with the baseline (scripts/lib/deadcode-policy.mjs). */
import { describe, expect, it } from 'vitest';
import {
  compare,
  identities,
  run,
} from '../../../scripts/lib/deadcode-policy.mjs';

const report = {
  issues: [
    {
      file: 'app/a.ts',
      files: [],
      exports: [{ name: 'unused' }, { name: 'other' }],
      types: [{ name: 'T' }],
      duplicates: [[{ name: 'a' }, { name: 'default' }]],
      enumMembers: { Color: [{ name: 'Red' }] },
      owners: [{ name: '@team' }],
    },
    { file: 'app/old.ts', files: [{ name: 'app/old.ts' }], exports: [] },
    { file: 'package.json', dependencies: [{ name: 'left-pad' }] },
  ],
};

describe('identities', () => {
  it('names every issue by kind, file and name, sorted, without the keys that are not kinds', () => {
    expect(identities(report)).toEqual([
      'dependencies\tpackage.json\tleft-pad',
      'duplicates\tapp/a.ts\ta|default',
      'enumMembers\tapp/a.ts\tColor.Red',
      'exports\tapp/a.ts\tother',
      'exports\tapp/a.ts\tunused',
      'files\tapp/old.ts\tapp/old.ts',
      'types\tapp/a.ts\tT',
    ]);
  });

  it('is empty for an empty report, and refuses a report without an issues list (CRO-2)', () => {
    expect(identities({ issues: [] })).toEqual([]);
    expect(() => identities(undefined)).toThrow(/no issues list/);
    expect(() => identities({ files: [] })).toThrow(/no issues list/);
  });

  it('counts a kind it does not know, such as one a newer knip adds (CRO-2)', () => {
    expect(
      identities({
        issues: [
          {
            file: 'package.json',
            catalog: [{ name: 'react' }],
            subpaths: [{ name: './x' }],
          },
        ],
      })
    ).toEqual(['catalog\tpackage.json\treact', 'subpaths\tpackage.json\t./x']);
  });

  it('tells apart members of two enums, in the array form of knip 6 (CRO-3)', () => {
    expect(
      identities({
        issues: [
          {
            file: 'app/e.ts',
            enumMembers: [
              { namespace: 'A', name: 'Red' },
              { namespace: 'B', name: 'Red' },
            ],
            exports: [{ namespace: 'model', name: 'pick' }],
          },
        ],
      })
    ).toEqual([
      'enumMembers\tapp/e.ts\tA.Red',
      'enumMembers\tapp/e.ts\tB.Red',
      'exports\tapp/e.ts\tpick',
    ]);
  });

  it('tells apart the same package in two pnpm catalogs (CRO-6)', () => {
    expect(
      identities({
        issues: [
          {
            file: 'pnpm-workspace.yaml',
            catalog: [
              { namespace: 'default', name: 'react' },
              { namespace: 'react18', name: 'react' },
            ],
          },
        ],
      })
    ).toEqual([
      'catalog\tpnpm-workspace.yaml\tdefault.react',
      'catalog\tpnpm-workspace.yaml\treact18.react',
    ]);
  });

  it('names a group of duplicates the same whatever the order of its exports (CRO-3)', () => {
    const group = (a: string, b: string) => ({
      issues: [{ file: 'app/d.ts', duplicates: [[{ name: a }, { name: b }]] }],
    });
    expect(identities(group('logger', 'default'))).toEqual(
      identities(group('default', 'logger'))
    );
  });
});

describe('compare', () => {
  const baseline = ['exports\tapp/a.ts\tother', 'exports\tapp/a.ts\tunused'];

  it('finds a new issue even when the count stays the same (a swap)', () => {
    const swapped = ['exports\tapp/a.ts\tother', 'exports\tapp/b.ts\tfresh'];
    expect(compare(swapped, baseline)).toEqual({
      added: ['exports\tapp/b.ts\tfresh'],
      gone: ['exports\tapp/a.ts\tunused'],
    });
  });

  it('passes the baseline itself', () => {
    expect(compare(baseline, baseline)).toEqual({ added: [], gone: [] });
  });

  it('reports what was removed from the code, so the baseline shrinks', () => {
    expect(compare([baseline[0]], baseline)).toEqual({
      added: [],
      gone: [baseline[1]],
    });
  });
});

describe('run (CRO-1, CRO-5)', () => {
  const knip = (...names: string[]) => ({
    issues: [{ file: 'app/a.ts', exports: names.map(name => ({ name })) }],
  });
  const baseline = ['exports\tapp/a.ts\told'];

  it('passes the baseline itself', () => {
    const r = run({ report: knip('old'), baseline, argv: [] });
    expect(r.code).toBe(0);
    expect(r.write).toBeNull();
  });

  it('fails on a new issue, and on a gone one', () => {
    const added = run({ report: knip('old', 'fresh'), baseline, argv: [] });
    expect(added.code).toBe(1);
    expect(added.err.join('\n')).toMatch(
      /new dead code: exports {2}app\/a.ts {2}fresh/
    );
    const gone = run({ report: knip(), baseline, argv: [] });
    expect(gone.code).toBe(1);
    expect(gone.err.join('\n')).toMatch(/gone from the code/);
  });

  it('writes a shrunk baseline', () => {
    const r = run({ report: knip(), baseline, argv: ['--write'] });
    expect(r.code).toBe(0);
    expect(r.write?.issues).toEqual([]);
  });

  it('refuses to write a baseline that grows, even when another issue is gone (a swap)', () => {
    const r = run({ report: knip('fresh'), baseline, argv: ['--write'] });
    expect(r.code).toBe(1);
    expect(r.write).toBeNull();
    expect(r.err.join('\n')).toMatch(/--write refused: 1 new issue/);
  });

  it('writes a baseline that grows only with --allow-growth, and prints what grew', () => {
    const r = run({
      report: knip('fresh'),
      baseline,
      argv: ['--write', '--allow-growth'],
    });
    expect(r.code).toBe(0);
    expect(r.write?.issues).toEqual(['exports\tapp/a.ts\tfresh']);
    expect(r.err.join('\n')).toMatch(
      /baseline grows: exports {2}app\/a.ts {2}fresh/
    );
  });

  it('throws on a report without an issues list, so the gate step fails', () => {
    expect(() => run({ report: {}, baseline, argv: [] })).toThrow();
  });
});
