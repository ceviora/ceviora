import { describe, expect, it } from 'vitest';
import { lockfileColumns } from '@/app/lib/github-app/workflow-store';

const hints = (keepDependencies: boolean) => ({
  hints: { bySlug: new Map(), scope: 'all' as const, keepDependencies },
});

describe('lockfileColumns', () => {
  it('writes the head the run saw, also when no hints are written', () => {
    expect(lockfileColumns({}, { headSha: 'h1' })).toEqual({
      lastWorkflowSeenSha: 'h1',
    });
  });

  it('a run that replaces the hints writes the blob sha, or null when there is no lockfile', () => {
    expect(
      lockfileColumns(hints(false), { headSha: 'h1', blobSha: 'b1' })
    ).toEqual({ lastWorkflowSeenSha: 'h1', lastHintLockfileSha: 'b1' });
    expect(lockfileColumns(hints(false), {})).toEqual({
      lastHintLockfileSha: null,
    });
  });

  it('a run that kept the dependency hints leaves the column', () => {
    expect(
      lockfileColumns(hints(true), { headSha: 'h1', blobSha: 'b1' })
    ).toEqual({ lastWorkflowSeenSha: 'h1' });
  });
});
