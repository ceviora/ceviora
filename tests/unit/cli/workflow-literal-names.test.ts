// @vitest-environment node
/**
 * The env names of one value are followed up to a limit (50). A reading of an expression to the real end of its string
 * literal (`format('}}', env.A0, ...)`) comes after the expressions cut at the first `}}`, so the names it holds do not
 * use the limit before the name that leads to the head: `${{ format('}}', env.A0 ... ) }}${{ env.EVIL }}` is critical
 * whatever the number of names in the literal (ADR-0028 section 2).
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

const names = (n: number) =>
  Array.from({ length: n }, (_, i) => `env.A${i}`).join(', ');

describe('names in a literal reading and the name that leads to the head', () => {
  it('is critical without a literal reading', () => {
    expect(pwnRequests('${{ env.EVIL }}')).toEqual(['critical']);
  });

  it.each([1, 49, 50, 51, 120])(
    'is critical after a literal reading that holds %i env names',
    n => {
      expect(
        pwnRequests(`\${{ format('}}', ${names(n)}) }}\${{ env.EVIL }}`)
      ).toEqual(['critical']);
    }
  );

  it('is critical when the name comes before the literal reading', () => {
    expect(
      pwnRequests(`\${{ env.EVIL }}\${{ format('}}', ${names(60)}) }}`)
    ).toEqual(['critical']);
  });
});
