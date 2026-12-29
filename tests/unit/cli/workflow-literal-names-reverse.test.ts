// @vitest-environment node
/**
 * The opposite order of `workflow-literal-names.test.ts`: the name that leads to the head is in a reading to the real end
 * of a string literal (`'}}' && env.EVIL`), and the names after it are in the expression cut at the next `}}`. The two
 * kinds of expression keep 50 names each, so neither uses the limit of the other (ADR-0028 section 2).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { auditDirectory } from '../../../cli/lib/workflow-audit.mjs';

const SHA = 'a'.repeat(40);
const sandboxes: string[] = [];
afterAll(() => {
  for (const d of sandboxes) rmSync(d, { recursive: true, force: true });
});

type Found = { rule: string; severity: string };

function pwnRequests(ref: string) {
  const dir = mkdtempSync(join(tmpdir(), 'cvr-litnames-'));
  sandboxes.push(dir);
  const wf = join(dir, '.github/workflows');
  mkdirSync(wf, { recursive: true });
  writeFileSync(
    join(wf, 't.yml'),
    `on: pull_request_target
permissions: {}
jobs:
  b:
    runs-on: ubuntu-latest
    env:
      EVIL: \${{ github.event.pull_request.head.sha }}
    steps:
      - uses: actions/checkout@${SHA}
        with:
          persist-credentials: false
          ref: "${ref}"
      - run: make
`
  );
  const found = auditDirectory(wf, { public: false }).findings as Found[];
  return found.filter(f => f.rule === 'pwn-request').map(f => f.severity);
}

const list = (n: number, glue: string) =>
  Array.from({ length: n }, (_, i) => `env.A${i}`).join(glue);

const SHAPES: Array<[string, (n: number) => string]> = [
  [
    'a literal in a logical expression',
    n => `\${{ '}}' && env.EVIL }}\${{ ${list(n, ' && ')} && '' }}`,
  ],
  [
    'a format string with the literal as an argument',
    n => `\${{ format('{1}', '}}', env.EVIL) }}\${{ ${list(n, ' || ')} }}`,
  ],
  [
    'a comparison with the literal',
    n =>
      `\${{ env.X == '}}' && 'main' || env.EVIL }}\${{ format('', ${list(n, ', ')}) }}`,
  ],
];

describe.each(SHAPES)('%s, then names in a cut expression', (_, shape) => {
  it.each([1, 49, 50, 51, 60, 120])(
    'is critical when the cut expression holds %i env names',
    n => {
      expect(pwnRequests(shape(n))).toEqual(['critical']);
    }
  );
});
