// @vitest-environment node
/**
 * The forms that are read as unknown (a non-literal subscript of github, whitespace around a dot, an env scope that is
 * an expression, an actions/github-script step, a full-form call of a file of the same repository) only raise a verdict:
 * adding one of them to a workflow never lowers the severity of what it reports (ADR-0028 section 2).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { auditDirectory } from '../../../cli/lib/workflow-audit.mjs';

const SHA = 'a'.repeat(40);
const RANK: Record<string, number> = {
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
};
const sandboxes: string[] = [];
afterAll(() => {
  for (const d of sandboxes) rmSync(d, { recursive: true, force: true });
});

type Shape = {
  ref: string;
  jobEnv?: string;
  stepEnv?: string;
  before?: string;
  extraJob?: string;
};

const HEAD = '${{ github.event.pull_request.head.sha }}';
const BASES: Shape[] = [
  { ref: 'main' },
  { ref: '${{ github.sha }}' },
  { ref: HEAD },
  { ref: '${{ env.R }}', jobEnv: '      R: main\n' },
  { ref: '${{ env.R }}', jobEnv: `      R: ${HEAD}\n` },
  { ref: '${{ env.R }}', jobEnv: '      R: ${{ env.Q }}\n      Q: main\n' },
  { ref: '${{ matrix.k }}' },
  {
    ref: '${{ steps.s.outputs.o }}',
    before:
      '      - id: s\n        run: echo "o=${{ github.head_ref }}" >> "$GITHUB_OUTPUT"\n',
  },
];

const MUTATIONS: Record<string, (s: Shape) => Shape> = {
  'a spaced dot in another expression': s => ({
    ...s,
    ref: `${s.ref}-\${{ github . sha }}`,
  }),
  'a non-literal subscript of github in another expression': s => ({
    ...s,
    ref: `${s.ref}-\${{ github.event.pull_request[matrix.k].sha }}`,
  }),
  'an env of the step that is an expression': s => ({
    ...s,
    stepEnv: '        env: ${{ fromJSON(github.event.pull_request.body) }}\n',
  }),
  'an actions/github-script step before the checkout': s => ({
    ...s,
    before: `${s.before ?? ''}      - uses: actions/github-script@${SHA}\n        with:\n          script: "core.exportVariable('R', 'x')"\n`,
  }),
  'a full-form call of a file of the same repository': s => ({
    ...s,
    extraJob:
      '  call:\n    uses: acme/app/.github/workflows/c.yml@main\n    permissions: {}\n',
  }),
};

function severities(shape: Shape) {
  const dir = mkdtempSync(join(tmpdir(), 'cvr-monotonic-'));
  sandboxes.push(dir);
  const wf = join(dir, '.github/workflows');
  mkdirSync(wf, { recursive: true });
  writeFileSync(
    join(wf, 't.yml'),
    `name: t
on: pull_request_target
permissions: {}
jobs:
  build:
    runs-on: ubuntu-latest
${shape.jobEnv ? `    env:\n${shape.jobEnv}` : ''}    strategy:
      matrix:
        k: [a]
    steps:
${shape.before ?? ''}      - uses: actions/checkout@${SHA}
${shape.stepEnv ?? ''}        with:
          ref: ${JSON.stringify(shape.ref)}
          persist-credentials: false
${shape.extraJob ?? ''}`
  );
  writeFileSync(
    join(wf, 'c.yml'),
    `name: c
on: workflow_call
permissions: {}
jobs:
  x:
    runs-on: ubuntu-latest
    steps:
      - run: echo hi
`
  );
  const found = auditDirectory(wf, { public: false }) as {
    errors: string[];
    findings: { rule: string; severity: string; job: string }[];
  };
  expect(found.errors).toEqual([]);
  // the worst severity per rule and job (a step may be added before the others)
  const worst = new Map<string, number>();
  for (const f of found.findings) {
    const key = `${f.rule}:${f.job}`;
    worst.set(key, Math.max(worst.get(key) ?? 0, RANK[f.severity]));
  }
  return worst;
}

describe('a form that is read as unknown only raises a verdict', () => {
  for (const [name, mutate] of Object.entries(MUTATIONS)) {
    it.each(BASES.map((b, i) => [i, b] as const))(
      `${name}: base %i`,
      (_, base) => {
        const before = severities(base);
        const after = severities(mutate(base));
        for (const [key, rank] of before)
          expect(after.get(key) ?? 0, key).toBeGreaterThanOrEqual(rank);
      }
    );
  }
});
