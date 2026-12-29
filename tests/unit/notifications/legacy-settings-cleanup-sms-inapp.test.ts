// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import {
  cleanupLegacyNotificationSettings,
  LegacySettingsLeftError,
} from '@/app/lib/notifications/legacy-settings-cleanup';

const counts = (...n: number[]) => {
  const q = vi.fn();
  for (const v of n) q.mockResolvedValueOnce([{ n: BigInt(v) }]);
  return q;
};
type Statement = { sql: string; values: unknown[] };
const stmt = (call: unknown[]) => call[0] as Statement;
const whereOf = (call: unknown[]) => stmt(call).sql.split('WHERE ')[1];

describe('cleanupLegacyNotificationSettings: the steps', () => {
  it('a dry-run counts the five steps apart and never changes', async () => {
    const db = { $executeRaw: vi.fn(), $queryRaw: counts(1, 2, 3, 4, 5) };
    await expect(
      cleanupLegacyNotificationSettings(db as never, false)
    ).resolves.toEqual({
      rows: 1,
      slackRows: 2,
      smsRows: 3,
      inAppRows: 4,
      smsLogRows: 5,
    });
    expect(db.$executeRaw).not.toHaveBeenCalled();
  });

  it('--apply: EMAIL, SMS and IN_APP are emptied whole with no key list, SLACK removes its keys, the SMS logs are deleted', async () => {
    const db = {
      $executeRaw: vi
        .fn()
        .mockResolvedValueOnce(1)
        .mockResolvedValueOnce(2)
        .mockResolvedValueOnce(3)
        .mockResolvedValueOnce(4)
        .mockResolvedValueOnce(5),
      $queryRaw: counts(0, 0, 0, 0, 0),
    };
    await expect(
      cleanupLegacyNotificationSettings(db as never, true)
    ).resolves.toEqual({
      rows: 1,
      slackRows: 2,
      smsRows: 3,
      inAppRows: 4,
      smsLogRows: 5,
    });
    const calls = db.$executeRaw.mock.calls;
    expect(calls).toHaveLength(5);
    for (const [i, channel] of [
      [0, 'EMAIL'],
      [2, 'SMS'],
      [3, 'IN_APP'],
    ] as const) {
      expect(stmt(calls[i]!).values).toEqual([channel]);
      expect(stmt(calls[i]!).sql).toContain("SET settings = '{}'::jsonb");
      expect(stmt(calls[i]!).sql).toContain(
        "settings IS DISTINCT FROM '{}'::jsonb"
      );
      // no list of keys: an unknown key is emptied as well
      expect(stmt(calls[i]!).sql).not.toContain('jsonb_exists_any');
    }
    const slack = stmt(calls[1]!);
    expect(slack.values.flat()).toEqual(
      expect.arrayContaining(['SLACK', 'channel', 'username', 'iconEmoji'])
    );
    expect(slack.sql).toContain('jsonb_exists_any');
    const log = stmt(calls[4]!);
    expect(log.sql).toMatch(/^DELETE FROM notification_logs WHERE /);
    expect(log.values).toEqual(['SMS']);
  });

  it('the count, the change and the recount of every step share one WHERE', async () => {
    const db = {
      $executeRaw: vi.fn().mockResolvedValue(0),
      $queryRaw: counts(0, 0, 0, 0, 0),
    };
    await cleanupLegacyNotificationSettings(db as never, true);
    for (let i = 0; i < 5; i++) {
      const change = db.$executeRaw.mock.calls[i]!;
      const recount = db.$queryRaw.mock.calls[i]!;
      expect(whereOf(recount)).toBe(whereOf(change));
      // the WHERE's values come last in the change (the SLACK change also has the key list in its SET)
      expect(stmt(change).values.slice(-stmt(recount).values.length)).toEqual(
        stmt(recount).values
      );
    }
  });

  it.each([
    ['EMAIL', [1, 0, 0, 0, 0]],
    ['SLACK', [0, 1, 0, 0, 0]],
    ['SMS', [0, 0, 1, 0, 0]],
    ['IN_APP', [0, 0, 0, 1, 0]],
    ['the SMS logs', [0, 0, 0, 0, 1]],
  ])('--apply fails when only %s rows are left', async (_name, left) => {
    const db = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      $queryRaw: counts(...left),
    };
    await expect(
      cleanupLegacyNotificationSettings(db as never, true)
    ).rejects.toBeInstanceOf(LegacySettingsLeftError);
  });
});
