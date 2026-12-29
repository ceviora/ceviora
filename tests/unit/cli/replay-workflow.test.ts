// @vitest-environment node
// What a workflow file says about secrets, permissions and `uses`, with reusable workflows resolved. Pure.
import { describe, expect, it } from 'vitest';
import {
  analyzeWorkflow,
  apiJobsFor,
  classifyUses,
  MAX_EXPANDED_JOBS,
} from '../../../cli/lib/replay-workflow.mjs';

// CPU time of this thread in ms: a busy machine stretches it far less than the wall clock
const cpuMsSince = (start: NodeJS.CpuUsage) => {
  const used = process.threadCpuUsage(start);
  return (used.user + used.system) / 1000;
};

type Entry = {
  key: string;
  secrets: Set<string>;
  dynamicSecrets: boolean;
  unresolved: Set<string>;
  writePermissions: Set<string>;
  environments: Set<string>;
  uses: { kind: string; repo?: string }[];
};
const analyze = (text: string, files: Record<string, string> = {}) =>
  analyzeWorkflow(text, p => files[p] ?? null) as Entry[];
const call = (path: string, extra = '') =>
  `on: push\njobs:\n  call:\n    uses: ./.github/workflows/${path}\n${extra}`;

describe('reusable workflows', () => {
  it('stops at a cycle a -> b -> a and asks', () => {
    const files = {
      '.github/workflows/b.yml': call('a.yml', '    secrets: inherit\n'),
      '.github/workflows/a.yml': call('b.yml', '    secrets: inherit\n'),
    };
    const [job] = analyze(call('a.yml', '    secrets: inherit\n'), files);
    expect(job.unresolved.has('reusable-unresolved')).toBe(true);
  });

  it('follows four levels and asks about a fifth', () => {
    const leaf =
      'on: workflow_call\njobs:\n  x:\n    runs-on: y\n    steps:\n      - run: echo ${{ secrets.LEAF }}\n';
    const chain = (depth: number) => {
      const files: Record<string, string> = {};
      for (let i = 1; i <= depth; i++) {
        files[`.github/workflows/l${i}.yml`] =
          i === depth ? leaf : call(`l${i + 1}.yml`, '    secrets: inherit\n');
      }
      return analyze(call('l1.yml', '    secrets: inherit\n'), files)[0];
    };
    const four = chain(4);
    expect(four.secrets.has('LEAF')).toBe(true);
    expect(four.unresolved.size).toBe(0);
    const five = chain(5);
    expect(five.unresolved.has('workflow-too-complex')).toBe(true);
  });

  it('brings the callee job permissions (write) into the calling job', () => {
    const callee =
      'on: workflow_call\njobs:\n  x:\n    runs-on: y\n    permissions:\n      id-token: write\n      contents: read\n    steps:\n      - run: echo\n';
    const [job] = analyze(call('c.yml'), { '.github/workflows/c.yml': callee });
    expect([...job.writePermissions]).toEqual(['id-token: write']);
  });

  it('asks about secrets: inherit into a workflow of another repository', () => {
    const [job] = analyze(
      'on: push\njobs:\n  call:\n    uses: org/repo/.github/workflows/x.yml@v1\n    secrets: inherit\n'
    );
    expect([...job.unresolved].sort()).toEqual([
      'external-reusable',
      'external-reusable-inherits-secrets',
    ]);
    expect(job.uses[0]).toMatchObject({
      kind: 'external-reusable',
      repo: 'org/repo',
    });
  });

  it('carries a toJSON(secrets) of the callee through inherit, not through an explicit map', () => {
    const callee =
      'on: workflow_call\njobs:\n  x:\n    runs-on: y\n    steps:\n      - run: echo ${{ toJSON(secrets) }}\n';
    const files = { '.github/workflows/c.yml': callee };
    expect(
      analyze(call('c.yml', '    secrets: inherit\n'), files)[0].dynamicSecrets
    ).toBe(true);
    expect(
      analyze(
        call('c.yml', '    secrets:\n      A: ${{ secrets.B }}\n'),
        files
      )[0].dynamicSecrets
    ).toBe(false);
  });

  it('asks about a callee that is not YAML, is too large, or is missing', () => {
    const r = (files: Record<string, string>) => [
      ...analyze(call('c.yml'), files)[0].unresolved,
    ];
    expect(r({})).toEqual(['reusable-unresolved']);
    expect(r({ '.github/workflows/c.yml': 'a: [unclosed' })).toEqual([
      'reusable-unresolved',
    ]);
    expect(
      r({
        '.github/workflows/c.yml': `on: x\n# ${'a'.repeat(1_100_000)}\njobs: {}\n`,
      })
    ).toEqual(['workflow-too-complex']);
  });
});

describe('limits', () => {
  it('expands at most MAX_EXPANDED_JOBS jobs: 20 jobs x 4 levels is cheap and asks', () => {
    const level = (next: string | null) =>
      `on: workflow_call\njobs:\n${Array.from({ length: 20 }, (_, i) =>
        next
          ? `  j${i}:\n    uses: ./.github/workflows/${next}.yml\n`
          : `  j${i}:\n    runs-on: y\n`
      ).join('')}`;
    const files = {
      '.github/workflows/l1.yml': level('l2'),
      '.github/workflows/l2.yml': level('l3'),
      '.github/workflows/l3.yml': level('l4'),
      '.github/workflows/l4.yml': level(null),
    };
    const started = process.threadCpuUsage();
    const jobs = analyze(level('l1').replace('workflow_call', 'push'), files);
    expect(cpuMsSince(started)).toBeLessThan(1000);
    expect(jobs.some(j => j.unresolved.has('workflow-too-complex'))).toBe(true);
    expect(MAX_EXPANDED_JOBS).toBe(500);
  });

  it('a workflow of more than a megabyte is not read', () => {
    expect(
      analyzeWorkflow(`on: x\njobs: {}\n# ${'a'.repeat(1_100_000)}`, () => null)
    ).toBeNull();
    expect(
      analyzeWorkflow(undefined as unknown as string, () => null)
    ).toBeNull();
    expect(analyzeWorkflow('jobs: [1]', () => null)).toBeNull();
  });
});

describe('uses', () => {
  it.each([
    [
      'actions/checkout@v4',
      { kind: 'action', repo: 'actions/checkout', ref: 'v4' },
    ],
    [
      'Owner/Repo/sub/dir@abc',
      { kind: 'action', repo: 'owner/repo', path: 'sub/dir' },
    ],
    [
      'o/r/.github/workflows/x.yml@v1',
      { kind: 'external-reusable', repo: 'o/r' },
    ],
    ['./.github/workflows/x.yml', { kind: 'local-reusable' }],
    ['./.github/actions/x', { kind: 'local-action' }],
    ['docker://alpine:3', { kind: 'docker' }],
    ['${{ matrix.action }}', { kind: 'dynamic' }],
    ['not-a-reference', { kind: 'dynamic' }],
    [42, { kind: 'dynamic' }],
  ])('classifies %s', (value, expected) => {
    expect(classifyUses(value as string)).toMatchObject(expected);
  });
});

describe('job names from the API', () => {
  const entry = { key: 'build', name: 'Build it' };
  it.each([
    ['build', true],
    ['Build it', true],
    ['build (18)', true],
    ['Build it (ubuntu, 20)', true],
    ['caller / build', false],
    ['build / inner', true],
    ['rebuild', false],
  ])('%s', (name, matches) => {
    expect(apiJobsFor(entry, [{ name }]).length).toBe(matches ? 1 : 0);
  });
});
