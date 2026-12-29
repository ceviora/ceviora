/** ADR-0031: who has switched e-mail off; a read that fails opts nobody out */
import { describe, expect, it, vi } from 'vitest';
import {
  emailOptedOut,
  mailableUserIds,
} from '@/app/lib/notifications/delivery-preferences';

vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

const dbWith = (findMany: (...a: unknown[]) => Promise<unknown>) =>
  ({ notificationSetting: { findMany } }) as never;

describe('emailOptedOut', () => {
  it('asks once for the e-mail rows that are off, for the given users', async () => {
    const findMany = vi.fn(async () => [{ userId: 'a' }, { userId: 'c' }]);
    const out = await emailOptedOut(dbWith(findMany), ['a', 'b', 'c']);
    expect([...out].sort()).toEqual(['a', 'c']);
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany).toHaveBeenCalledWith({
      where: {
        userId: { in: ['a', 'b', 'c'] },
        channel: 'EMAIL',
        isEnabled: false,
      },
      select: { userId: true },
    });
  });

  it('no row means nobody is opted out', async () => {
    expect(
      (
        await emailOptedOut(
          dbWith(async () => []),
          ['a']
        )
      ).size
    ).toBe(0);
  });

  it('no users: no query', async () => {
    const findMany = vi.fn();
    expect((await emailOptedOut(dbWith(findMany), [])).size).toBe(0);
    expect(findMany).not.toHaveBeenCalled();
  });

  it('fails open: a read error opts nobody out', async () => {
    const out = await emailOptedOut(
      dbWith(async () => {
        throw new Error('connection lost');
      }),
      ['a', 'b']
    );
    expect(out.size).toBe(0);
  });
});

describe('mailableUserIds', () => {
  const users = [
    { id: 'a', emailVerified: true },
    { id: 'b', emailVerified: true },
    { id: 'c', emailVerified: false },
    { id: 'd', emailVerified: null },
    { id: 'e' },
  ];

  it('verified addresses of people who have not switched e-mail off; the query asks only about the verified', async () => {
    const findMany = vi.fn(async () => [{ userId: 'b' }]);
    const out = await mailableUserIds(dbWith(findMany), users, {
      enabled: true,
    });
    expect([...out]).toEqual(['a']);
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ userId: { in: ['a', 'b'] } }),
      })
    );
  });

  it('not enabled: nobody, and no query', async () => {
    const findMany = vi.fn();
    expect(
      (await mailableUserIds(dbWith(findMany), users, { enabled: false })).size
    ).toBe(0);
    expect(findMany).not.toHaveBeenCalled();
  });

  it('a read error still mails the verified (fail open)', async () => {
    const out = await mailableUserIds(
      dbWith(async () => {
        throw new Error('down');
      }),
      users,
      { enabled: true }
    );
    expect([...out].sort()).toEqual(['a', 'b']);
  });
});
