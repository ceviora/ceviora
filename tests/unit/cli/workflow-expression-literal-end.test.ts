// @vitest-environment node
/**
 * The runner ends an expression at the first `}}` outside a string literal: a `}}` inside `'...'` does not end it, so
 * the text after it is still the expression. The scan reads the expression as written and, when a literal is left
 * open, once more to its real end, in one pass over the text (ADR-0028 section 2).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { auditDirectory } from '../../../cli/lib/workflow-audit.mjs';
import { scanExpressions } from '../../../cli/lib/workflow-graph.mjs';

const sandboxes: string[] = [];
afterAll(() => {
  for (const d of sandboxes) rmSync(d, { recursive: true, force: true });
});

type Found = { rule: string; severity: string };
function audit(on: string, run: string) {
  const dir = mkdtempSync(join(tmpdir(), 'cvr-litend-'));
  sandboxes.push(dir);
  const wf = join(dir, '.github/workflows');
  mkdirSync(wf, { recursive: true });
  writeFileSync(
    join(wf, 't.yml'),
    `name: t\non: ${on}\npermissions: {}\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ${JSON.stringify(run)}\n`
  );
  const found = auditDirectory(wf, { public: false }).findings as Found[];
  return (rule: string) =>
    found.filter(f => f.rule === rule).map(f => f.severity);
}

const exprs = (text: string) =>
  scanExpressions(text).found.map((f: { expr: string }) => f.expr);

describe('a }} inside a string literal', () => {
  it('does not hide an untrusted value that follows it (script-injection high)', () => {
    const run = 'echo "${{ format(\'}}{0}\', github.event.issue.title) }}"';
    expect(audit('issues', run)('script-injection')).toEqual(['high']);
  });

  it('reads both the cut at the first }} and the real end', () => {
    expect(exprs("${{ format('}}{0}', a.b) }}")).toEqual([
      "format('",
      "format('}}{0}', a.b)",
    ]);
  });

  it('keeps a format string with braces and an escaped quote as one expression', () => {
    expect(exprs("${{ format('{{{0}}}', matrix.x) }} z")).toContain(
      "format('{{{0}}}', matrix.x)"
    );
    expect(exprs("${{ 'it''s }} fine' }} ${{ a }}")).toContain(
      "'it''s }} fine'"
    );
  });

  it('does not report the sha of a trusted expression after a plain one', () => {
    expect(
      audit('issues', 'echo ${{ github.sha }}')('script-injection')
    ).toEqual([]);
  });

  it('an unclosed quote reads as written and stops trying', () => {
    const found = scanExpressions("${{ 'x }} ${{ github.event.issue.title }}");
    expect(found.found.map((f: { expr: string }) => f.expr)).toEqual([
      "'x",
      'github.event.issue.title',
    ]);
  });

  it('is not slower on a 1 MiB hostile text (CPU time)', () => {
    const M = 1024 * 1024;
    for (const [unit, tail] of [
      ["${{ ' }} ' ", ''],
      ["${{ ' }} ' ", '}}'],
      ["${{ ' }}", ''],
      ['${{ ', ''],
    ] as const) {
      const text = unit.repeat(Math.floor(M / unit.length)) + tail;
      const before = process.threadCpuUsage();
      scanExpressions(text, 5000);
      const used = process.threadCpuUsage(before);
      expect((used.user + used.system) / 1000).toBeLessThan(500);
    }
  });
});
