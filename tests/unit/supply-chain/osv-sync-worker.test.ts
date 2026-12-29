import { describe, expect, it } from 'vitest';
import {
  osvSyncEnabled,
  processOsvSyncJob,
} from '@/app/workers/osv-sync-worker';

describe('OSV sync worker', () => {
  it('is opt-in: only OSV_SYNC_ENABLED=true starts it', () => {
    expect(osvSyncEnabled({})).toBe(false);
    expect(osvSyncEnabled({ OSV_SYNC_ENABLED: '1' })).toBe(false);
    expect(osvSyncEnabled({ OSV_SYNC_ENABLED: 'true' })).toBe(true);
  });

  it('refuses a job for an ecosystem it does not mirror (job data is not trusted)', async () => {
    await expect(processOsvSyncJob('../npm')).rejects.toThrow(
      'unsupported ecosystem'
    );
  });
});
