// @vitest-environment node
/**
 * The delivery of the vendor incident job reads a time taken before the notice stage starts (#268): its window then
 * starts no later than the notices', and a notice created in the run is never given up on in the same run. The notice
 * stage is made to take a few milliseconds, so a time read after it would come out later than its start.
 */
import { describe, expect, it, vi } from 'vitest';

let noticesStarted = 0;
const createPendingNotices = vi.fn(async () => {
  noticesStarted = Date.now();
  await new Promise(resolve => setTimeout(resolve, 20));
  return 0;
});
const deliverPendingNotices = vi.fn(async () => ({ considered: 0 }));
vi.mock('@/app/lib/vendors/notify', () => ({
  createPendingNotices,
  deliverPendingNotices,
}));
vi.mock('@/app/lib/vendors/incidents', () => ({
  loadVendors: vi.fn(async () => []),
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

describe('the order of the clocks of the notices and the delivery (#268 CRO-5)', () => {
  it('the delivery time is no later than the start of the notice stage', async () => {
    await processVendorIncidentJob(
      { VENDOR_INCIDENT_JOB_ENABLED: 'true' } as NodeJS.ProcessEnv,
      { db: {} as never },
      'notify'
    );
    const deliver = deliverPendingNotices.mock.calls.at(-1) as unknown[];
    const now = (deliver[1] as { now: Date }).now.getTime();
    expect(noticesStarted).toBeGreaterThan(0);
    expect(now).toBeLessThanOrEqual(noticesStarted);
  });
});
