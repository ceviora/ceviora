// @vitest-environment node
/**
 * Turning the workflow check off deletes the vendor hints; the columns that vouch for them go back to null with them
 * (ADR-0028 section 4), so a later check never skips by a value whose hints are gone.
 */
import { describe, expect, it } from 'vitest';
import { WORKFLOW_COLUMNS_RESET } from '@/app/lib/github/workflow-scan';

describe('WORKFLOW_COLUMNS_RESET', () => {
  it.each(['lastHintLockfileSha', 'lastWorkflowSeenSha'] as const)(
    'returns %s to null',
    column => {
      expect(WORKFLOW_COLUMNS_RESET[column]).toBeNull();
    }
  );
});
