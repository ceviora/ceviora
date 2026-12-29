// @vitest-environment node
/**
 * The ingest stages of the vendor incident job (news, feeds) read the `now` a caller gives for the notices too, so that a
 * test that fixes the time does not depend on the real date (the 7-day lookback of the news). Without it they read the
 * real time, as before: a feed item published after a fixed start would be read as dated in the future.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/app/lib/vendors/notify', () => ({
  createPendingNotices: vi.fn(async () => 0),
  deliverPendingNotices: vi.fn(async () => ({ considered: 0 })),
}));
const loadVendors = vi.fn(async () => [{ id: 'v' }]);
vi.mock('@/app/lib/vendors/incidents', () => ({
  loadVendors,
  ingestVendorNews: vi.fn(),
  ingestVendorFeeds: vi.fn(),
}));
vi.mock('@/app/lib/database/advisory-lock', () => ({
  withAdvisoryLock: async (
    _db: unknown,
    _key: unknown,
    run: () => unknown
  ) => ({
    ran: true,
    value: await run(),
  }),
}));
vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { processVendorIncidentJob } from '@/app/workers/vendor-incident-worker';

const on = {
  VENDOR_INCIDENT_JOB_ENABLED: 'true',
  VENDOR_INCIDENT_FETCH_ENABLED: 'true',
} as NodeJS.ProcessEnv;
const db = {} as never;
const ingestNews = vi.fn(async () => ({ candidates: 0, created: 0 }));
const ingestFeeds = vi.fn(async () => ({}));

afterEach(() => {
  ingestNews.mockClear();
  ingestFeeds.mockClear();
});

describe('the clock of the ingest stages', () => {
  it('passes the given now to the news and the feeds', async () => {
    const now = new Date('2026-11-12T12:00:00Z');
    await processVendorIncidentJob(on, {
      db,
      ingestNews: ingestNews as never,
      ingestFeeds: ingestFeeds as never,
      notifyDeps: { now },
    });
    expect(ingestNews).toHaveBeenCalledWith(db, [{ id: 'v' }], { now });
    expect(ingestFeeds).toHaveBeenCalledWith(db, [{ id: 'v' }], { now });
  });
  it('leaves the real time to them when no now is given', async () => {
    await processVendorIncidentJob(on, {
      db,
      ingestNews: ingestNews as never,
      ingestFeeds: ingestFeeds as never,
    });
    expect(ingestNews).toHaveBeenCalledWith(db, [{ id: 'v' }], {});
    expect(ingestFeeds).toHaveBeenCalledWith(db, [{ id: 'v' }], {});
  });
});

describe('the feed options and the clock together (CRO-4)', () => {
  it('passes both the feed options and the given now to the feeds', async () => {
    const now = new Date('2026-11-12T12:00:00Z');
    const feed = { timeoutMs: 1000 } as never;
    await processVendorIncidentJob(on, {
      db,
      ingestNews: ingestNews as never,
      ingestFeeds: ingestFeeds as never,
      notifyDeps: { now },
      feed,
    });
    expect(ingestFeeds).toHaveBeenCalledWith(db, [{ id: 'v' }], { feed, now });
  });
});

describe('the delivery reads a time taken before the notices (CRO-3)', () => {
  it('gives the delivery a time no later than the start of the notice stage', async () => {
    const notify = await import('@/app/lib/vendors/notify');
    const before = Date.now();
    await processVendorIncidentJob(
      { VENDOR_INCIDENT_JOB_ENABLED: 'true' } as NodeJS.ProcessEnv,
      { db },
      'notify'
    );
    const deliver = vi.mocked(notify.deliverPendingNotices).mock.calls.at(-1)!;
    const at = (deliver[1] as { now: Date }).now.getTime();
    expect(at).toBeGreaterThanOrEqual(before);
    expect(at).toBeLessThanOrEqual(Date.now());
  });
});
