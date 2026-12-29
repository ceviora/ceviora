// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

import { recordInboxFirstView } from '@/app/lib/github/inbox-milestone';

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-11-15T12:00:00Z');

function fakeDb(installedDaysAgo: number | null, seen = false) {
  const create = vi.fn(async () => ({}));
  const tx = {
    $executeRaw: vi.fn(async () => 1),
    auditLog: {
      findFirst: vi.fn(async () => (seen ? { id: 'x' } : null)),
      create,
    },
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
  return { db: db as never, create, transaction: db.$transaction };
}

const input = {
  userId: 'u',
  teamId: 't',
  counts: { malicious: 1, vulnerable: 2 },
  now: NOW,
};

describe('the inbox milestone and the audit retention (TPA-3)', () => {
  it('records for an installation younger than the short retention', async () => {
    const { db, create } = fakeDb(10);
    await recordInboxFirstView(db, input);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('records on the boundary day (89 days)', async () => {
    const { db, create } = fakeDb(89);
    await recordInboxFirstView(db, input);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('does not record for an installation older than the retention: a missing row may be a deleted one', async () => {
    const { db, create, transaction } = fakeDb(91);
    await recordInboxFirstView(db, input);
    expect(create).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
  });

  it('follows AUDIT_LOG_RETENTION_DAYS', async () => {
    vi.stubEnv('AUDIT_LOG_RETENTION_DAYS', '200');
    try {
      const { db, create } = fakeDb(150);
      await recordInboxFirstView(db, input);
      expect(create).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('records nothing without an installation, and nothing twice', async () => {
    const none = fakeDb(null);
    await recordInboxFirstView(none.db, input);
    expect(none.create).not.toHaveBeenCalled();
    const seen = fakeDb(5, true);
    await recordInboxFirstView(seen.db, input);
    expect(seen.create).not.toHaveBeenCalled();
  });
});
