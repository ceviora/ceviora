// @vitest-environment node
/**
 * The inbox milestone with the counts given as a function (a request narrowed to one project passes the team's count
 * this way): the function runs only when the row is about to be written, and its failure stays inside the milestone.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

import { recordInboxFirstView } from '@/app/lib/github/inbox-milestone';

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-11-15T12:00:00Z');

function fakeDb(installedDaysAgo: number | null, seen = false) {
  const create = vi.fn(async (_: unknown) => ({}));
  const tx = {
    $executeRaw: vi.fn(async () => 1),
    auditLog: { findFirst: vi.fn(async () => null), create },
  };
  const db = {
    githubInstallation: {
      findFirst: vi.fn(async () =>
        installedDaysAgo === null
          ? null
          : {
              githubInstallationId: 1n,
              createdAt: new Date(NOW.getTime() - installedDaysAgo * DAY),
            }
      ),
    },
    auditLog: { findFirst: vi.fn(async () => (seen ? { id: 'x' } : null)) },
    $transaction: vi.fn(async (fn: (t: typeof tx) => Promise<void>) => fn(tx)),
  };
  return { db: db as never, create };
}

const base = { userId: 'u', teamId: 't', now: NOW };

describe('the inbox milestone with lazy counts', () => {
  it('writes the counts the function returns', async () => {
    const { db, create } = fakeDb(1);
    const counts = vi.fn(async () => ({ malicious: 3, vulnerable: 7 }));
    await recordInboxFirstView(db, { ...base, counts });
    expect(counts).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(1);
    const data = (create.mock.calls[0]![0] as { data: { details: object } })
      .data.details;
    expect(data).toMatchObject({ findingsMalicious: 3, findingsVulnerable: 7 });
  });

  it.each([
    ['the team was already seen', fakeDb(1, true)],
    ['the team has no installation', fakeDb(null)],
    ['the installation is older than the retention', fakeDb(400)],
  ])('does not call the function when %s', async (_, { db, create }) => {
    const counts = vi.fn(async () => ({ malicious: 0, vulnerable: 0 }));
    await recordInboxFirstView(db, { ...base, counts });
    expect(counts).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it('writes nothing and does not throw when the function fails', async () => {
    const { db, create } = fakeDb(1);
    await expect(
      recordInboxFirstView(db, {
        ...base,
        counts: async () => {
          throw new Error('count failed');
        },
      })
    ).resolves.toBeUndefined();
    expect(create).not.toHaveBeenCalled();
  });
});
