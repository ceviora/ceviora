// @vitest-environment node
/**
 * The scan thread is the entry of the server scan: every file it imports, directly or not, is in the fingerprint (a
 * change of one raises WORKFLOW_RULES_VERSION), except the thread itself (it holds no rule) and the hint table (it has
 * its own version, HINTS_VERSION).
 */
import { readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(__dirname, '../../..');
const ENTRY = 'app/lib/github-app/workflow-scan-thread.mjs';
const OUTSIDE = new Set([ENTRY, 'cli/lib/vendor-hints.mjs']);
const fingerprint = JSON.parse(
  readFileSync(
    join(ROOT, 'app/lib/github-app/workflow-rules-fingerprint.json'),
    'utf8'
  )
) as { files: Record<string, string> };

const relativeImports = (file: string) =>
  [
    ...readFileSync(join(ROOT, file), 'utf8').matchAll(
      /(?:from|import)\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/g
    ),
  ].map(m => relative(ROOT, resolve(ROOT, dirname(file), m[1])));

function closure(entry: string) {
  const seen = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    if (/\.m?js$/.test(file)) queue.push(...relativeImports(file));
  }
  return seen;
}

describe('the fingerprint and the scan thread', () => {
  it('reaches the core and the rules from the thread', () => {
    const reached = closure(ENTRY);
    expect(reached).toContain('app/lib/github-app/workflow-scan-core.mjs');
    expect(reached).toContain('cli/lib/workflow-rules.mjs');
  });

  it('names every file the thread imports, directly or not', () => {
    const missing = [...closure(ENTRY)]
      .filter(f => !OUTSIDE.has(f) && !(f in fingerprint.files))
      .sort();
    expect(missing).toEqual([]);
  });

  it('names no file that the thread does not reach', () => {
    const reached = closure(ENTRY);
    expect(Object.keys(fingerprint.files).filter(f => !reached.has(f))).toEqual(
      []
    );
  });
});
