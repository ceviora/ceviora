// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { cleanupLegacyNotificationSettings } from '@/app/lib/notifications/legacy-settings-cleanup';

describe('cleanupLegacyNotificationSettings: a count query that returns no row', () => {
  it('a dry-run reports 0 for every channel when $queryRaw returns []', async () => {
    const db = {
      $executeRaw: vi.fn(),
      $queryRaw: vi.fn().mockResolvedValue([]),
    };
    await expect(
      cleanupLegacyNotificationSettings(db as never, false)
    ).resolves.toEqual({
      rows: 0,
      slackRows: 0,
      smsRows: 0,
      inAppRows: 0,
      smsLogRows: 0,
    });
    expect(db.$queryRaw).toHaveBeenCalledTimes(5);
    expect(db.$executeRaw).not.toHaveBeenCalled();
  });
});
