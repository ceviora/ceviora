// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import {
  cleanupLegacyNotificationSettings,
  LegacySettingsLeftError,
} from '@/app/lib/notifications/legacy-settings-cleanup';

describe('cleanupLegacyNotificationSettings leftovers', () => {
  it('--apply fails when only SLACK rows are left after the update', async () => {
    const db = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      $queryRaw: vi
        .fn()
        .mockResolvedValueOnce([{ n: 0n }])
        .mockResolvedValueOnce([{ n: 1n }])
        .mockResolvedValueOnce([{ n: 0n }])
        .mockResolvedValueOnce([{ n: 0n }])
        .mockResolvedValueOnce([{ n: 0n }]),
    };
    await expect(
      cleanupLegacyNotificationSettings(db as never, true)
    ).rejects.toBeInstanceOf(LegacySettingsLeftError);
  });
});
