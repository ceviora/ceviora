// @vitest-environment node
/**
 * The workflow check of the App path (ADR-0028 sections 1-3): the files it reads and the limits decided before a fetch,
 * the value that says nothing changed, the thread and its checked result, the same findings as the CLI, and that no
 * secret name, expression or credential leaves the check.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { auditDirectory } from '../../../cli/lib/workflow-audit.mjs';
import { findingKey } from '../../../cli/lib/findings.mjs';
import { scanWorkflowFiles } from '@/app/lib/github-app/workflow-scan-core.mjs';
import {
  MAX_WORKFLOW_FILES,
  planWorkflowFiles,
  scanWorkflowsIsolated,
  workflowInputSha,
  workflowResultOfThread,
  type GithubListing,
} from '@/app/lib/github-app/workflow-scan';
import {
  directDependencies,
  isEvidence,
  vendorEvidence,
} from '@/app/lib/github-app/workflow-hints';
import { MAX_WORKFLOW_FILE_BYTES } from '@/app/lib/github-app/client';

const sha = (n: number) => n.toString(16).padStart(40, '0');
const blob = (
  path: string,
  n: number,
  extra: Record<string, unknown> = {}
) => ({
  path,
  type: 'blob',
  sha: sha(n),
  size: 100,
  mode: '100644',
  ...extra,
});
const ROOT = [
  { path: '.github', type: 'tree', sha: sha(1) },
  { path: 'src', type: 'tree', sha: sha(2) },
];

describe('planWorkflowFiles', () => {
  it('reads the workflows directly under workflows/, the actions under actions/ and the root action, in the CLI order', () => {
    const listing: GithubListing = {
      truncated: false,
      tree: [
        { path: 'workflows', type: 'tree', sha: sha(3) },
        blob('workflows/b.yml', 10),
        blob('workflows/a.yaml', 11),
        blob('workflows/nested/c.yml', 12),
        blob('workflows/readme.md', 13),
        blob('actions/setup/action.yml', 14),
        blob('actions/a/b/c/d/e/f/action.yaml', 15),
        blob('actions/a/b/c/d/e/f/g/action.yml', 16),
        blob('dependabot.yml', 17),
      ],
    };
    const plan = planWorkflowFiles([...ROOT, blob('action.yml', 20)], listing);
    expect(plan.files.map(f => [f.path, f.kind])).toEqual([
      ['.github/workflows/a.yaml', 'workflow'],
      ['.github/workflows/b.yml', 'workflow'],
      ['.github/actions/a/b/c/d/e/f/action.yaml', 'action'],
      ['.github/actions/setup/action.yml', 'action'],
      ['action.yml', 'action'],
    ]);
    expect(plan.partial).toBe(false);
    expect([...plan.listed!].sort()).toEqual(
      plan.files.map(f => f.path).sort()
    );
  });

  it('decides the limits from the listing before anything is fetched, and marks the run partial', () => {
    const many: GithubListing = {
      truncated: false,
      tree: Array.from({ length: MAX_WORKFLOW_FILES + 5 }, (_, i) =>
        blob(`workflows/w${String(i).padStart(3, '0')}.yml`, 100 + i)
      ),
    };
    const plan = planWorkflowFiles(ROOT, many);
    expect(plan.files).toHaveLength(MAX_WORKFLOW_FILES);
    expect(plan.partial).toBe(true);
    // every listed file still counts for closing (it is in the listing)
    expect(plan.listed!.size).toBe(MAX_WORKFLOW_FILES + 5);

    const big = planWorkflowFiles(ROOT, {
      truncated: false,
      tree: [
        blob('workflows/big.yml', 1, { size: MAX_WORKFLOW_FILE_BYTES + 1 }),
        blob('workflows/nosize.yml', 2, { size: undefined }),
        ...Array.from({ length: 9 }, (_, i) =>
          blob(`workflows/m${i}.yml`, 10 + i, { size: 1_000_000 })
        ),
      ],
    });
    // 8 files of 1 MB fit in the 8 MiB total; the rest, the oversized one and one without a size are not read
    expect(big.files).toHaveLength(8);
    expect(big.partial).toBe(true);
  });

  it('does not read a link, a submodule, an odd path, and reads nothing for closing from a truncated listing', () => {
    const plan = planWorkflowFiles(ROOT, {
      truncated: false,
      tree: [
        blob('workflows/link.yml', 1, { mode: '120000' }),
        { path: 'workflows/sub.yml', type: 'commit', sha: sha(2) },
        blob(`workflows/${'x'.repeat(520)}.yml`, 3),
        blob('workflows/bad\u0007.yml', 4),
        blob('workflows/ok.yml', 5),
      ],
    });
    expect(plan.files.map(f => f.path)).toEqual(['.github/workflows/ok.yml']);
    expect(plan.partial).toBe(true);
    const cut = planWorkflowFiles(ROOT, {
      truncated: true,
      tree: [blob('workflows/ok.yml', 5)],
    });
    expect(cut.listed).toBeNull();
    expect(cut.partial).toBe(true);
  });
});

describe('workflowInputSha', () => {
  it('changes with the .github tree, a root action, .yarnrc.yml and the visibility, and with nothing else', () => {
    const at = (root: typeof ROOT, isPrivate = true, tree = sha(1)) =>
      workflowInputSha({ githubTreeSha: tree, root, isPrivate });
    const base = at(ROOT);
    expect(
      at([...ROOT, { path: 'README.md', type: 'blob', sha: sha(9) }])
    ).toBe(base);
    expect(at(ROOT, true, sha(5))).not.toBe(base);
    expect(at(ROOT, false)).not.toBe(base);
    expect(at([...ROOT, blob('action.yml', 7)])).not.toBe(base);
    expect(at([...ROOT, blob('.yarnrc.yml', 8)])).not.toBe(base);
  });
});

const WORKFLOW = `
on:
  pull_request_target:
jobs:
  build:
    runs-on: self-hosted
    env:
      TOKEN: \${{ secrets.MY_SECRET_NAME }}
    steps:
      - uses: actions/checkout@v4
        with:
          ref: \${{ github.event.pull_request.head.sha }}
      - uses: some-org/deploy-action@main
      - uses: docker://someone:\${{ secrets.DOCKER_PASSWORD }}@registry.example/x
      - run: echo "\${{ github.event.pull_request.title }}" \${{ secrets.MY_SECRET_NAME }}
      - run: npm install
  call:
    uses: other-org/reusable/.github/workflows/w.yml@v1
`;
const ACTION = `
runs:
  using: composite
  steps:
    - uses: aws-actions/configure-aws-credentials@v4
`;

describe('scanWorkflowFiles (the thread side)', () => {
  const files = [
    { path: '.github/workflows/ci.yml', kind: 'workflow', text: WORKFLOW },
    { path: '.github/actions/x/action.yml', kind: 'action', text: ACTION },
    { path: '.github/workflows/broken.yml', kind: 'workflow', text: 'a: [' },
  ];

  it('returns only the stored values, and nothing of a secret, an expression or a credential', () => {
    const out = scanWorkflowFiles({
      files,
      isPrivate: true,
      hasYarnrcYml: false,
    });
    const text = JSON.stringify(out);
    for (const leak of [
      'MY_SECRET_NAME',
      'DOCKER_PASSWORD',
      'secrets.',
      '${{',
      'someone',
      'pull_request.title',
    ])
      expect(text).not.toContain(leak);
    expect(out.findings.every(f => Object.keys(f).length === 8)).toBe(true);
    expect(out.findings.map(f => f.rule)).not.toContain('secrets-exposure');
    expect(out.files).toEqual([
      { path: '.github/workflows/ci.yml', ok: true },
      { path: '.github/actions/x/action.yml', ok: true },
      { path: '.github/workflows/broken.yml', ok: false },
    ]);
    const unpinned = out.findings.filter(f => f.rule === 'unpinned-action');
    // the docker reference with a credential is a finding, without its value
    expect(unpinned.map(f => f.subject ?? '(null)').sort()).toEqual([
      '(null)',
      'actions/checkout@v4',
      'aws-actions/configure-aws-credentials@v4',
      'other-org/reusable/.github/workflows/w.yml@v1',
      'some-org/deploy-action@main',
    ]);
    expect(out.uses.sort()).toEqual([
      'actions/checkout',
      'other-org/reusable',
      'some-org/deploy-action',
    ]);
  });

  it('finds what the CLI finds for the same files (except the two rules the server does not run)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wf-parity-'));
    try {
      for (const f of files) {
        mkdirSync(dirname(join(dir, f.path)), { recursive: true });
        writeFileSync(join(dir, f.path), f.text);
      }
      writeFileSync(join(dir, 'action.yml'), ACTION);
      const cli = auditDirectory(join(dir, '.github', 'workflows'), {
        public: false,
      });
      const expected = cli.findings
        .filter(
          (f: { rule: string }) =>
            !['secrets-exposure', 'npmrc-token'].includes(f.rule)
        )
        .map(
          (f: {
            rule: string;
            severity: string;
            repoPath: string;
            job: string | null;
            step: number | null;
            line: number;
          }) => ({
            key: findingKey([
              f.rule,
              f.repoPath,
              f.job ?? '-',
              String(f.step ?? '-'),
            ]),
            rule: f.rule,
            severity: f.severity,
            path: f.repoPath,
            job: f.job ?? '-',
            step: f.step,
            line: f.line,
          })
        );
      const server = scanWorkflowFiles({
        files: [...files, { path: 'action.yml', kind: 'action', text: ACTION }],
        isPrivate: true,
        hasYarnrcYml: false,
      }).findings.map(({ subject: _s, ...f }) => f);
      const order = (a: { key: string }, b: { key: string }) =>
        a.key.localeCompare(b.key);
      expect(server.sort(order)).toEqual(expected.sort(order));
      expect(expected.length).toBeGreaterThan(5);
      // the CLI ran the secrets rule on the same file: the server leaves it out on purpose
      expect(
        cli.findings.some(
          (f: { rule: string }) => f.rule === 'secrets-exposure'
        )
      ).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rates a self-hosted runner by the visibility GitHub reported', () => {
    const sev = (isPrivate: boolean) =>
      scanWorkflowFiles({
        files: [files[0]],
        isPrivate,
        hasYarnrcYml: false,
      }).findings.find(f => f.rule === 'self-hosted-runner')?.severity;
    expect(sev(false)).toBe('high');
    expect(sev(true)).toBe('medium');
  });
});

// a finding's identity as the CLI builds it (rule:file:job:step)
const FINDING_ID = [
  'unpinned-action',
  '.github/workflows/ci.yml',
  'build',
  '0',
].join(':');

describe('the thread and its result', () => {
  const planned = [
    {
      path: '.github/workflows/ci.yml',
      sha: sha(1),
      kind: 'workflow' as const,
    },
  ];

  it('runs the check in its own thread', async () => {
    const result = await scanWorkflowsIsolated(
      [{ ...planned[0], text: WORKFLOW }],
      { isPrivate: true, hasYarnrcYml: false }
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect([...result.checked]).toEqual(['.github/workflows/ci.yml']);
      expect(result.findings.length).toBeGreaterThan(3);
    }
  });

  it('ends a thread that takes too long, and an abort rejects', async () => {
    const slow = join(mkdtempSync(join(tmpdir(), 'wf-thread-')), 'slow.mjs');
    writeFileSync(slow, 'for (;;) {}\n');
    expect(
      await scanWorkflowsIsolated(
        [],
        { isPrivate: true, hasYarnrcYml: false },
        {
          script: slow,
          timeoutMs: 200,
        }
      )
    ).toEqual({ ok: false, reason: 'timeout' });
    const controller = new AbortController();
    const pending = scanWorkflowsIsolated(
      [],
      { isPrivate: true, hasYarnrcYml: false },
      { script: slow, timeoutMs: 5000, signal: controller.signal }
    );
    controller.abort(new Error('deadline'));
    await expect(pending).rejects.toThrow('deadline');
  });

  it('refuses a message of another shape and keeps only findings of files asked about and checked', () => {
    const finding = {
      key: FINDING_ID,
      rule: 'unpinned-action',
      severity: 'high',
      path: '.github/workflows/ci.yml',
      job: 'build',
      step: 0,
      line: 3,
      subject: 'a/b@v1',
    };
    const msg = (extra: Record<string, unknown>) => ({
      kind: 'message' as const,
      message: {
        files: [{ path: '.github/workflows/ci.yml', ok: true }],
        findings: [finding],
        uses: [],
        ...extra,
      },
    });
    expect(
      workflowResultOfThread(msg({ details: ['x'] }), planned)
    ).toMatchObject({
      ok: false,
      reason: 'invalid',
    });
    expect(
      workflowResultOfThread(
        msg({ findings: [{ ...finding, details: 'secret' }] }),
        planned
      )
    ).toMatchObject({ ok: false, reason: 'invalid' });
    const elsewhere = {
      ...finding,
      path: '.github/workflows/zz.yml',
      key: findingKey([
        'unpinned-action',
        '.github/workflows/zz.yml',
        'build',
        '0',
      ]),
    };
    const other = workflowResultOfThread(
      msg({ findings: [finding, elsewhere] }),
      planned
    );
    expect(other.ok && other.findings.map(f => f.key)).toEqual([finding.key]);
    // a key that is not the one the CLI builds from the other fields is refused (it could carry anything)
    expect(
      workflowResultOfThread(
        msg({ findings: [{ ...finding, key: 'k2' }] }),
        planned
      )
    ).toMatchObject({ ok: false, reason: 'invalid' });
    // a job part that is not an id, `-` or a digest is refused
    expect(
      workflowResultOfThread(
        msg({ findings: [{ ...finding, job: 'a b' }] }),
        planned
      )
    ).toMatchObject({ ok: false, reason: 'invalid' });
    // a digest stands for a key that is not a job id: the column is null; a subject outside its shape is null
    const digest = '~0123456789abcdef';
    const odd = workflowResultOfThread(
      msg({
        findings: [
          {
            ...finding,
            job: digest,
            key: findingKey([
              'unpinned-action',
              '.github/workflows/ci.yml',
              digest,
              '0',
            ]),
            subject: 'docker://x',
          },
        ],
      }),
      planned
    );
    expect(odd.ok && odd.findings[0]).toMatchObject({
      job: null,
      subject: null,
    });
    // the rules the server does not run are refused even if the thread sends them
    expect(
      workflowResultOfThread(
        msg({
          findings: [
            {
              ...finding,
              rule: 'secrets-exposure',
              key: findingKey([
                'secrets-exposure',
                '.github/workflows/ci.yml',
                'build',
                '0',
              ]),
            },
          ],
        }),
        planned
      )
    ).toMatchObject({ ok: false, reason: 'invalid' });
    expect(workflowResultOfThread({ kind: 'heap' }, planned)).toMatchObject({
      ok: false,
      reason: 'invalid',
    });
    expect(
      workflowResultOfThread(
        { kind: 'thread-failed', detail: 'exit-1' },
        planned
      )
    ).toMatchObject({ ok: false, reason: 'thread-failed' });
  });
});

describe('vendor evidence', () => {
  it('names vendors from direct dependencies, root and .github names and uses, with weak hints marked', () => {
    const evidence = vendorEvidence({
      root: [
        ...ROOT,
        { path: 'vercel.json', type: 'blob', sha: sha(5) },
        { path: 'supabase', type: 'tree', sha: sha(6) },
        { path: 'Procfile', type: 'blob', sha: sha(7) },
      ],
      github: {
        truncated: false,
        tree: [{ path: 'workflows', type: 'tree', sha: sha(8) }],
      },
      dependencies: directDependencies([
        { name: '@sentry/node', direct: true },
        { name: 'stripe', direct: false },
        { name: '../evil', direct: true },
      ]),
      uses: ['aws-actions/configure-aws-credentials', 'Bad/Name!'],
    });
    expect(Object.fromEntries(evidence)).toEqual({
      github: [{ kind: 'file', value: '.github/workflows' }],
      vercel: [{ kind: 'file', value: 'vercel.json' }],
      aws: [{ kind: 'action', value: 'aws-actions/configure-aws-credentials' }],
      supabase: [{ kind: 'file', value: 'supabase/config.toml', weak: true }],
      sentry: [{ kind: 'dependency', value: '@sentry/node' }],
      heroku: [{ kind: 'file', value: 'Procfile', weak: true }],
    });
  });

  it('keeps only items of the stored shape', () => {
    expect(isEvidence({ kind: 'file', value: '.env' })).toBe(false);
    expect(isEvidence({ kind: 'action', value: 'a/b' })).toBe(true);
    expect(isEvidence({ kind: 'dependency', value: 'x', weak: false })).toBe(
      false
    );
    expect(isEvidence({ kind: 'secret', value: 'x' })).toBe(false);
  });
});

afterAll(() => undefined);
