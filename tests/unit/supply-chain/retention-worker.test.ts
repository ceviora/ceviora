import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SUPPLY_CHAIN_RETENTION_CRON,
  supplyChainRetentionEnabled,
} from '@/app/workers/supply-chain-retention-worker';
import {
  OSV_SYNC_RUN_RETENTION_MS,
  PR_REF_HEAD_RETENTION_MS,
  REF_HEAD_RETENTION_MS,
  retentionEnabled,
  SNAPSHOT_RETENTION_MS,
} from '@/app/lib/supply-chain/retention';
import { BASELINE_WINDOW_MS } from '@/app/lib/supply-chain/suspicious';

describe('supply-chain retention worker (DB-1)', () => {
  it('is opt-in: only SUPPLY_CHAIN_RETENTION_ENABLED=true turns it on (it deletes rows)', () => {
    for (const fn of [supplyChainRetentionEnabled, retentionEnabled]) {
      expect(fn({})).toBe(false);
      expect(fn({ SUPPLY_CHAIN_RETENTION_ENABLED: '1' })).toBe(false);
      expect(fn({ SUPPLY_CHAIN_RETENTION_ENABLED: 'false' })).toBe(false);
      expect(fn({ SUPPLY_CHAIN_RETENTION_ENABLED: 'true' })).toBe(true);
    }
  });

  it('runs once a day', () => {
    expect(SUPPLY_CHAIN_RETENTION_CRON).toMatch(/^\d+ \d+ \* \* \*$/);
  });

  it('keeps snapshots at least as long as the suspicious-submission window needs them', () => {
    expect(SNAPSHOT_RETENTION_MS).toBeGreaterThan(BASELINE_WINDOW_MS);
    expect(PR_REF_HEAD_RETENTION_MS).toBeLessThan(REF_HEAD_RETENTION_MS);
    expect(OSV_SYNC_RUN_RETENTION_MS).toBe(90 * 24 * 3600 * 1000);
  });
});

describe('processSupplyChainRetentionJob', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
    vi.clearAllMocks();
  });

  async function load() {
    vi.resetModules();
    const batchDb = { name: 'batch-client' };
    const apiDb = { name: 'api-client' };
    const runRetention = vi.fn(async () => ({
      deleted: {},
      skipped: [],
      truncated: [],
      failed: [],
    }));
    const getBatchPrisma = vi.fn(() => batchDb);
    vi.doMock('@/app/lib/prisma-batch', () => ({ getBatchPrisma }));
    vi.doMock('@/app/lib/prisma', () => ({ prisma: apiDb }));
    vi.doMock('@/app/lib/supply-chain/retention', async importOriginal => ({
      ...(await importOriginal<
        typeof import('@/app/lib/supply-chain/retention')
      >()),
      runRetention,
    }));
    const worker = await import('@/app/workers/supply-chain-retention-worker');
    return { worker, runRetention, getBatchPrisma, batchDb, apiDb };
  }

  it('runs on the batch client (long statement_timeout), not the API client (R1)', async () => {
    vi.stubEnv('SUPPLY_CHAIN_RETENTION_ENABLED', 'true');
    const { worker, runRetention, batchDb, apiDb } = await load();

    await worker.processSupplyChainRetentionJob();

    expect(runRetention).toHaveBeenCalledTimes(1);
    expect(runRetention.mock.calls[0]![0]).toBe(batchDb);
    expect(runRetention.mock.calls[0]![0]).not.toBe(apiDb);
  });

  it('does nothing while the switch is off, even when a job is queued (SEC-4)', async () => {
    vi.stubEnv('SUPPLY_CHAIN_RETENTION_ENABLED', '');
    const { worker, runRetention, getBatchPrisma } = await load();

    const result = await worker.processSupplyChainRetentionJob();

    expect(result).toBeNull();
    expect(runRetention).not.toHaveBeenCalled();
    expect(getBatchPrisma).not.toHaveBeenCalled();
  });
});
