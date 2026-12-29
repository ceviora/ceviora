// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  error: vi.fn(),
  runRetention: vi.fn(),
  purge: vi.fn(),
  batch: { name: 'batch-client' },
  order: [] as string[],
}));

vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: { error: mocks.error, info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));
vi.mock('@/app/lib/prisma-batch', () => ({
  getBatchPrisma: () => mocks.batch,
}));
vi.mock('@/app/lib/supply-chain/retention', async importOriginal => ({
  ...(await importOriginal<
    typeof import('@/app/lib/supply-chain/retention')
  >()),
  runRetention: mocks.runRetention,
}));
vi.mock('@/app/lib/supply-chain/deleted-projects', () => ({
  purgeDeletedProjectFindings: mocks.purge,
}));

import { processSupplyChainRetentionJob } from '@/app/workers/supply-chain-retention-worker';

describe('the supply-chain retention job and the deleted projects', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
    mocks.order.length = 0;
  });

  it('purges the deleted projects after the retention, on the same batch client, and returns the retention result', async () => {
    vi.stubEnv('SUPPLY_CHAIN_RETENTION_ENABLED', 'true');
    const result = { deleted: {}, skipped: [], truncated: [], failed: [] };
    mocks.runRetention.mockImplementation(async () => {
      mocks.order.push('retention');
      return result;
    });
    mocks.purge.mockImplementation(async () => {
      mocks.order.push('purge');
      return {};
    });
    await expect(processSupplyChainRetentionJob()).resolves.toBe(result);
    expect(mocks.order).toEqual(['retention', 'purge']);
    expect(mocks.purge.mock.calls[0]![0]).toBe(mocks.batch);
    expect(mocks.purge.mock.calls[0]![1]()).toBeInstanceOf(Date);
  });

  it('a failed purge is logged without its message and does not fail the job', async () => {
    vi.stubEnv('SUPPLY_CHAIN_RETENTION_ENABLED', 'true');
    const result = { deleted: {}, skipped: [], truncated: [], failed: [] };
    mocks.runRetention.mockResolvedValue(result);
    mocks.purge.mockRejectedValue(
      Object.assign(new Error('secret-project-name'), { code: 'P1001' })
    );
    await expect(processSupplyChainRetentionJob()).resolves.toBe(result);
    expect(mocks.error).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(mocks.error.mock.calls)).not.toContain(
      'secret-project-name'
    );
    expect(JSON.stringify(mocks.error.mock.calls)).toContain('P1001');
  });

  it('a failed retention does not purge (the job fails as before)', async () => {
    vi.stubEnv('SUPPLY_CHAIN_RETENTION_ENABLED', 'true');
    mocks.runRetention.mockRejectedValue(new Error('down'));
    await expect(processSupplyChainRetentionJob()).rejects.toThrow('down');
    expect(mocks.purge).not.toHaveBeenCalled();
  });

  it('with the switch off neither runs', async () => {
    vi.stubEnv('SUPPLY_CHAIN_RETENTION_ENABLED', '');
    await expect(processSupplyChainRetentionJob()).resolves.toBeNull();
    expect(mocks.runRetention).not.toHaveBeenCalled();
    expect(mocks.purge).not.toHaveBeenCalled();
  });
});
