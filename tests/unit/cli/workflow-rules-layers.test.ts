// @vitest-environment node
/**
 * The layers of the workflow check: the files the server scan imports are all in the fingerprint (a change of one
 * raises WORKFLOW_RULES_VERSION), and the call graph is the lower layer (it imports no other file of the check).
 */
import { readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(__dirname, '../../..');
const fingerprint = JSON.parse(
  readFileSync(
    join(ROOT, 'app/lib/github-app/workflow-rules-fingerprint.json'),
    'utf8'
  )
);

const relativeImports = (file: string) =>
  [
    ...readFileSync(join(ROOT, file), 'utf8').matchAll(
      /(?:from|import)\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/g
    ),
  ].map(m => relative(ROOT, resolve(ROOT, dirname(file), m[1])));

function closure(entry: string): Set<string> {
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

// not in the fingerprint on purpose: the thread is the runner of the check (it holds no rule), and the hint table has
// its own version (HINTS_VERSION in cli/lib/vendor-hints.mjs)
const OUTSIDE = new Set([
  'app/lib/github-app/workflow-scan-thread.mjs',
  'cli/lib/vendor-hints.mjs',
]);

describe('the fingerprint', () => {
  it('names every file the scan core imports, directly or not', () => {
    const missing = [...closure('app/lib/github-app/workflow-scan-core.mjs')]
      .filter(f => !OUTSIDE.has(f) && !(f in fingerprint.files))
      .sort();
    expect(missing).toEqual([]);
  });
});

describe('cli/lib/workflow-graph.mjs', () => {
  it('imports no other file (it is the lower layer)', () => {
    expect(relativeImports('cli/lib/workflow-graph.mjs')).toEqual([]);
  });
});
