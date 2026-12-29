// @vitest-environment node
/**
 * The vendor incident job reads one clock: the `now` given for the notices (`notifyDeps.now`) is the time of both the
 * notice stage (which incidents are recent enough to announce) and the delivery stage. Without it, the real time is
 * used by both, as before.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const createPendingNotices = vi.fn(async () => 0);
const deliverPendingNotices = vi.fn(async () => ({ considered: 0 }));
vi.mock('@/app/lib/vendors/notify', () => ({
  createPendingNotices,
  deliverPendingNotices,
}));
vi.mock('@/app/lib/vendors/incidents', () => ({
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

const on = { VENDOR_INCIDENT_JOB_ENABLED: 'true' } as NodeJS.ProcessEnv;
const db = {} as never;

afterEach(() => {
  createPendingNotices.mockClear();
  deliverPendingNotices.mockClear();
});

describe('the clock of the vendor incident job', () => {
  it('passes the given now to the notice stage as well as to the delivery', async () => {
    const now = new Date('2026-11-12T12:00:00Z');
    await processVendorIncidentJob(on, { db, notifyDeps: { now } }, 'notify');
    expect(createPendingNotices).toHaveBeenCalledWith(db, now);
    expect(deliverPendingNotices).toHaveBeenCalledWith(db, { now });
  });
  it('leaves the real time to the notice stage when no now is given', async () => {
    await processVendorIncidentJob(on, { db }, 'notify');
    expect(createPendingNotices).toHaveBeenCalledWith(db, undefined);
  });
});
