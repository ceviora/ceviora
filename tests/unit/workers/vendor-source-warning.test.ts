// @vitest-environment node
/** The vendor job says at its start when it has nothing to read, and a failed look does not stop the worker. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const db = {
  securityNewsSource: { findFirst: vi.fn() },
  saasVendor: { findFirst: vi.fn() },
};
const log = vi.hoisted(() => ({
  error: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
  debug: vi.fn(),
}));
vi.mock('@/app/lib/prisma', () => ({
  get prisma() {
    return db;
  },
}));
vi.mock('@/app/lib/monitoring/logger', () => ({ logger: log }));
vi.mock('@/app/api/_lib/queue/manager', () => ({
  getQueueManager: () => ({
    createWorker: () => ({ close: vi.fn() }),
    getQueue: () => ({ upsertJobScheduler: vi.fn() }),
  }),
}));

const start = async () => {
  const worker = await import('@/app/workers/vendor-incident-worker');
  await worker.startVendorIncidentSync();
  await worker.stopVendorIncidentSync();
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('VENDOR_INCIDENT_FETCH_ENABLED', 'false');
});
afterEach(() => vi.unstubAllEnvs());

it('warns at the start when there is nothing to read', async () => {
  db.securityNewsSource.findFirst.mockResolvedValue(null);
  await start();
  expect(log.warn).toHaveBeenCalledTimes(1);
  expect(log.warn.mock.calls[0]![0]).toContain('nothing to read');
});

it('is silent when a feed is read', async () => {
  db.securityNewsSource.findFirst.mockResolvedValue({ id: 'f' });
  await start();
  expect(log.warn).not.toHaveBeenCalled();
});

it('starts even when the database does not answer', async () => {
  db.securityNewsSource.findFirst.mockRejectedValue(new Error('down'));
  await expect(start()).resolves.toBeUndefined();
  expect(log.error).toHaveBeenCalledTimes(1);
});
