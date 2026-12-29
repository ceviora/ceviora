// @vitest-environment node
/**
 * WORKFLOW_RULES_VERSION has to change with anything that can change what the workflow check finds (ADR-0028 section 2):
 * the stored findings' keys and the baseline depend on it. The digests of those files are written next to the version
 * (app/lib/github-app/workflow-rules-fingerprint.json); a change of one without a new version fails here. And the scan
 * thread's script is an entry of the server build (the built worker reads `dist/workflow-scan-thread.js`).
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { WORKFLOW_RULES_VERSION } from '../../../cli/lib/workflow-rules.mjs';
import { WORKFLOW_THREAD_ENTRY } from '@/app/lib/github-app/workflow-scan';

const ROOT = join(__dirname, '..', '..', '..');
const fingerprint = JSON.parse(
  readFileSync(
    join(ROOT, 'app/lib/github-app/workflow-rules-fingerprint.json'),
    'utf8'
  )
) as { version: string; files: Record<string, string> };

describe('the workflow rules version', () => {
  it('is the version the digests were taken with', () => {
    expect(fingerprint.version).toBe(WORKFLOW_RULES_VERSION);
  });

  it.each(Object.keys(fingerprint.files))(
    '%s has not changed since (raise WORKFLOW_RULES_VERSION and write the new digest when it does)',
    file => {
      const digest = createHash('sha256')
        .update(readFileSync(join(ROOT, file)))
        .digest('hex');
      expect(digest).toBe(fingerprint.files[file]);
    }
  );

  it('covers the rules, the parse, the key and the server side of the check', () => {
    expect(Object.keys(fingerprint.files).sort()).toEqual([
      'app/lib/github-app/workflow-scan-core.mjs',
      'app/lib/github-app/workflow-shapes.mjs',
      'cli/lib/finding-key.mjs',
      'cli/lib/unsafe-chars.mjs',
      'cli/lib/workflow-audit.mjs',
      'cli/lib/workflow-graph.mjs',
      'cli/lib/workflow-rules.mjs',
      'cli/lib/workflow-shell.mjs',
    ]);
  });
});

describe('the scan thread in the build', () => {
  it('is an entry of scripts/build-server.mjs under WORKFLOW_THREAD_ENTRY', () => {
    expect(
      readFileSync(join(ROOT, 'scripts/build-server.mjs'), 'utf8')
    ).toContain(
      `'${WORKFLOW_THREAD_ENTRY}': 'app/lib/github-app/workflow-scan-thread.mjs'`
    );
  });
});
