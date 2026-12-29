import { beforeEach, describe, expect, it, vi } from 'vitest';
import { savePreference } from '@/app/lib/notifications/preference-write';
import { buildPreferenceUpsert } from '@/app/lib/socket-handlers/notification-preferences';
import { getDefaultSettings } from '@/app/lib/notifications/default-settings';

const SCHEDULE = { days: ['MON'], from: '09:00' };
const SLACK = 'https://hooks.slack.com/services/T000/B000/XXXX';

const upsert = vi.fn(async (args: unknown) => args);
const findUnique = vi.fn();
const queryRaw = vi.fn(async () => []);
const executeRaw = vi.fn(async () => 1);
const db = {
  notificationSetting: { upsert, findUnique },
  $queryRaw: queryRaw,
  $executeRaw: executeRaw,
  $transaction: vi.fn(async (fn: (t: unknown) => unknown) => fn(db)),
};
const save = (pref: unknown) =>
  savePreference(db as never, 'u1', pref as never) as Promise<{
    update: Record<string, unknown>;
    create: Record<string, unknown>;
  }>;

beforeEach(() => {
  vi.clearAllMocks();
  findUnique.mockResolvedValue(null);
});

describe('savePreference: schedule', () => {
  it('without a merge (EMAIL): the schedule is written on update and create', async () => {
    const args = await save({
      channel: 'EMAIL',
      isEnabled: true,
      schedule: SCHEDULE,
    });
    expect(args.update['schedule']).toEqual(SCHEDULE);
    expect(args.create['schedule']).toEqual(SCHEDULE);
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it('with a merge (Slack + settings): the schedule is written on update and create', async () => {
    const args = await save({
      channel: 'SLACK',
      isEnabled: true,
      settings: { channel: '#a' },
      schedule: SCHEDULE,
    });
    expect(args.update['schedule']).toEqual(SCHEDULE);
    expect(args.create['schedule']).toEqual(SCHEDULE);
    expect(db.$transaction).toHaveBeenCalledTimes(1);
  });

  it('a schedule that is left out is not a key of update or create (the stored one stays)', async () => {
    for (const pref of [
      { channel: 'EMAIL', isEnabled: true },
      { channel: 'SLACK', isEnabled: true, settings: {} },
    ]) {
      const args = await save(pref);
      expect('schedule' in args.update).toBe(false);
      expect('schedule' in args.create).toBe(false);
    }
  });
});

describe('savePreference: the rest of the write', () => {
  it('makes the row exist (INSERT ... ON CONFLICT DO NOTHING) before it locks and reads it', async () => {
    await save({
      channel: 'SLACK',
      isEnabled: true,
      settings: { channel: '#b' },
    });
    const text = (executeRaw.mock.calls[0] as unknown as [string[]])[0].join(
      '?'
    );
    expect(text).toMatch(/INSERT INTO notification_settings/);
    expect(text).toMatch(/ON CONFLICT \("userId", channel\) DO NOTHING/);
    expect(executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
      queryRaw.mock.invocationCallOrder[0]!
    );
  });

  it('a save without a merge does not insert or lock', async () => {
    await save({ channel: 'EMAIL', isEnabled: true });
    expect(executeRaw).not.toHaveBeenCalled();
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it('locks the row before it reads it, and merges the stored secret', async () => {
    findUnique.mockResolvedValue({ settings: { webhookUrl: SLACK } });
    const args = await save({
      channel: 'SLACK',
      isEnabled: true,
      settings: { channel: '#b' },
    });
    expect(queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      findUnique.mock.invocationCallOrder[0]!
    );
    expect(args.update['settings']).toEqual({
      channel: '#b',
      webhookUrl: SLACK,
    });
  });

  it('a new row without settings gets the channel defaults, on create only', async () => {
    const args = await save({ channel: 'EMAIL', isEnabled: true });
    expect(args.create['settings']).toEqual(getDefaultSettings('EMAIL'));
    expect('settings' in args.update).toBe(false);
  });
});

describe('buildPreferenceUpsert: schedule and defaults', () => {
  it('schedule is added only when defined; settings default to {} without a default', () => {
    const none = buildPreferenceUpsert('u1', {
      channel: 'EMAIL',
      isEnabled: true,
    });
    expect('schedule' in none.update).toBe(false);
    expect(none.create.settings).toEqual({});
    const withIt = buildPreferenceUpsert('u1', {
      channel: 'EMAIL',
      isEnabled: true,
      schedule: SCHEDULE,
    });
    expect(withIt.update.schedule).toEqual(SCHEDULE);
  });
});
