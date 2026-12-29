// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import {
  cleanupLegacyNotificationSettings,
  LegacySettingsLeftError,
} from '@/app/lib/notifications/legacy-settings-cleanup';

describe('cleanupLegacyNotificationSettings with a stub db', () => {
  it('--apply fails when the recount still finds rows', async () => {
    const db = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      $queryRaw: vi.fn().mockResolvedValue([{ n: 1n }]),
    };
    await expect(
      cleanupLegacyNotificationSettings(db as never, true)
    ).rejects.toBeInstanceOf(LegacySettingsLeftError);
    expect(db.$executeRaw).toHaveBeenCalledTimes(5);
  });

  it('--apply reports both channels when nothing is left', async () => {
    const db = {
      $executeRaw: vi
        .fn()
        .mockResolvedValueOnce(3)
        .mockResolvedValueOnce(2)
        .mockResolvedValueOnce(1)
        .mockResolvedValueOnce(4)
        .mockResolvedValueOnce(6),
      $queryRaw: vi.fn().mockResolvedValue([{ n: 0n }]),
    };
    await expect(
      cleanupLegacyNotificationSettings(db as never, true)
    ).resolves.toEqual({
      rows: 3,
      slackRows: 2,
      smsRows: 1,
      inAppRows: 4,
      smsLogRows: 6,
    });
  });

  it('a dry-run only counts, per channel, and never updates', async () => {
    const db = {
      $executeRaw: vi.fn(),
      $queryRaw: vi
        .fn()
        .mockResolvedValueOnce([{ n: 4n }])
        .mockResolvedValueOnce([{ n: 5n }])
        .mockResolvedValueOnce([{ n: 6n }])
        .mockResolvedValueOnce([{ n: 7n }])
        .mockResolvedValueOnce([{ n: 8n }]),
    };
    await expect(
      cleanupLegacyNotificationSettings(db as never, false)
    ).resolves.toEqual({
      rows: 4,
      slackRows: 5,
      smsRows: 6,
      inAppRows: 7,
      smsLogRows: 8,
    });
    expect(db.$executeRaw).not.toHaveBeenCalled();
  });
});
