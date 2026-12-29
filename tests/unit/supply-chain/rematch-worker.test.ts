import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  processRematchJob,
  supplyChainRematchEnabled,
} from '@/app/workers/supply-chain-rematch-worker';
import {
  enqueueRematch,
  rematchJobOptions,
} from '@/app/lib/supply-chain/rematch-queue';
import { rematchEnabled } from '@/app/lib/supply-chain/rematch';

describe('supply-chain re-match switch and queue hand-over', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('is opt-in: only SUPPLY_CHAIN_REMATCH_ENABLED=true turns it on', () => {
    for (const fn of [supplyChainRematchEnabled, rematchEnabled]) {
      expect(fn({})).toBe(false);
      expect(fn({ SUPPLY_CHAIN_REMATCH_ENABLED: '1' })).toBe(false);
      expect(fn({ SUPPLY_CHAIN_REMATCH_ENABLED: 'false' })).toBe(false);
      expect(fn({ SUPPLY_CHAIN_REMATCH_ENABLED: 'true' })).toBe(true);
    }
  });

  it('uses the run id as the job id, so the sync and the sweep add one job', () => {
    expect(rematchJobOptions('run-1')).toMatchObject({
      jobId: 'run-1',
      attempts: 3,
    });
  });

  it('keeps a failed job for 6 hours: while it stays, adding the same jobId does nothing, so a run that always fails is retried at most every 6 hours', () => {
    const options = rematchJobOptions('run-1');
    expect(options.removeOnFail).toEqual({ age: 6 * 3600 });
    expect(options.removeOnComplete).toBe(true);
  });

  it('adds no job while the switch is off, and none for a skipped run', async () => {
    const add = vi.fn();
    const off = await enqueueRematch(
      { runId: 'r', status: 'succeeded' },
      { add }
    );
    vi.stubEnv('SUPPLY_CHAIN_REMATCH_ENABLED', 'true');
    const skipped = await enqueueRematch(
      { runId: 'r', status: 'skipped' },
      { add }
    );
    expect([off, skipped]).toEqual([false, false]);
    expect(add).not.toHaveBeenCalled();
  });

  it('adds the job for a finished run, and never throws when the queue fails (the sweep picks it up)', async () => {
    vi.stubEnv('SUPPLY_CHAIN_REMATCH_ENABLED', 'true');
    const add = vi.fn().mockResolvedValue(undefined);
    expect(
      await enqueueRematch({ runId: 'r1', status: 'partial' }, { add })
    ).toBe(true);
    expect(add).toHaveBeenCalledWith(
      'rematch-run',
      { runId: 'r1' },
      expect.objectContaining({ jobId: 'r1' })
    );
    const broken = vi.fn().mockRejectedValue(new Error('redis down'));
    expect(
      await enqueueRematch({ runId: 'r2', status: 'failed' }, { add: broken })
    ).toBe(false);
  });

  it('does nothing for a job left in Redis while the switch is off', async () => {
    vi.stubEnv('SUPPLY_CHAIN_REMATCH_ENABLED', '');
    expect(
      await processRematchJob({ name: 'rematch-run', data: { runId: 'r' } })
    ).toBeNull();
  });

  it('refuses an unknown job name and a job without a usable run id (never retried)', async () => {
    vi.stubEnv('SUPPLY_CHAIN_REMATCH_ENABLED', 'true');
    await expect(
      processRematchJob({ name: 'other', data: { runId: 'r' } })
    ).rejects.toThrow(/unknown job name/);
    await expect(
      processRematchJob({ name: 'rematch-run', data: { runId: '' } })
    ).rejects.toThrow(/without a run id/);
    await expect(
      processRematchJob({
        name: 'rematch-run',
        data: { runId: 'x'.repeat(65) },
      })
    ).rejects.toThrow(/without a run id/);
  });
});
