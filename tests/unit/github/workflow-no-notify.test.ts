// @vitest-environment node
/**
 * Workflow findings are shown on the project screen and in the inbox only: nothing in the code that reads or serves
 * them may send an Email, a Slack message or a Socket.IO event (ADR-0028 User decision 2).
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const FILES = [
  'app/lib/github/workflow-findings.ts',
  'app/lib/github/workflow-scan.ts',
  'app/lib/github/vendor-candidates.ts',
  'app/lib/github/workflow-view.ts',
  'app/api/teams/[teamId]/workflow-findings/route.ts',
  'app/api/teams/[teamId]/vendor-candidates/route.ts',
  'app/api/supply-chain/projects/[id]/workflow/route.ts',
  'app/api/github/installations/[id]/route.ts',
];

describe('workflow findings and vendor candidates are not sent anywhere', () => {
  it.each(FILES)('%s imports no notification channel', file => {
    const source = readFileSync(file, 'utf8');
    const imports = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map(
      m => m[1]!
    );
    for (const specifier of imports)
      expect(specifier).not.toMatch(
        /notif|slack|webhook|email|mail|socket|queue|bullmq|in-app-emitter/i
      );
  });
});
