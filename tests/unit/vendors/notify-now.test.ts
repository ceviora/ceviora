// @vitest-environment node
/**
 * The notice run after a manual registration (ADR-0024, 2026-11-18): the job data that selects it, the enqueue (only
 * while the job is on, a failure falls back to the regular run), and the words of the notice body (認証情報).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const add = vi.fn();
vi.mock('@/app/api/_lib/queue/manager', () => ({
  getQueueManager: () => ({ getQueue: (name: string) => ({ name, add }) }),
}));
vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { enqueueNoticeRun } from '@/app/lib/vendors/enqueue';
import {
  VENDOR_INCIDENT_QUEUE,
  jobStages,
  vendorIncidentProcessor,
} from '@/app/workers/vendor-incident-worker';
import { describeVendorIncident } from '@/app/lib/vendors/notify';

const on = { VENDOR_INCIDENT_JOB_ENABLED: 'true' } as NodeJS.ProcessEnv;

afterEach(() => {
  add.mockReset();
  vi.useRealTimers();
});

describe('jobStages', () => {
  it.each([
    [{ stages: 'notify' }, 'notify'],
    [{}, 'all'],
    [undefined, 'all'],
    [{ stages: 'notify', extra: 1 }, 'all'],
    [{ stages: 'feeds' }, 'all'],
    ['notify', 'all'],
  ])('reads %j as %s', (data, stages) => {
    expect(jobStages(data)).toBe(stages);
  });
});

describe('vendorIncidentProcessor', () => {
  it('runs the stages the job data asks for', async () => {
    const run = vi.fn(async () => null);
    await vendorIncidentProcessor({ data: { stages: 'notify' } }, run);
    await vendorIncidentProcessor({ data: {} }, run);
    expect(run.mock.calls.map(c => (c as unknown[])[2])).toEqual([
      'notify',
      'all',
    ]);
  });
});

describe('enqueueNoticeRun', () => {
  it('puts a notify-only job on the vendor incident queue', async () => {
    add.mockResolvedValue({ id: '1' });
    expect(await enqueueNoticeRun(on)).toBe('queued');
    expect(add).toHaveBeenCalledTimes(1);
    expect(add.mock.calls[0]![1]).toEqual({ stages: 'notify' });
    expect(add.mock.calls[0]![2]).toMatchObject({
      attempts: 3,
      backoff: { type: 'fixed' },
    });
    expect(VENDOR_INCIDENT_QUEUE).toBe('vendor-incident-sync');
  });

  it('puts nothing while the job is off', async () => {
    expect(await enqueueNoticeRun({} as NodeJS.ProcessEnv)).toBe('disabled');
    expect(add).not.toHaveBeenCalled();
  });

  it('falls back to the regular run when the queue fails or hangs', async () => {
    add.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    expect(await enqueueNoticeRun(on)).toBe('scheduled');
    vi.useFakeTimers();
    add.mockReturnValueOnce(new Promise(() => {}));
    const pending = enqueueNoticeRun(on);
    await vi.advanceTimersByTimeAsync(3500);
    expect(await pending).toBe('scheduled');
  });
});

describe('the notice body names the credentials as API keys, OAuth connections and tokens', () => {
  const base = {
    vendorName: 'Acme',
    title: 'Acme key leak',
    sourceUrl: 'https://blog.example.com/a',
    incidentId: '11111111-1111-4111-8111-111111111111',
    teamId: '22222222-2222-4222-8222-222222222222',
    domains: ['blog.example.com'],
    steps: [],
  };
  it.each(['confirmed', 'suspected'] as const)('%s', confidence => {
    const m = describeVendorIncident({ ...base, confidence });
    for (const body of [m.text, m.html, m.inAppBody]) {
      expect(body).toContain(
        'credentials you have given Acme (API keys, OAuth connections, tokens)'
      );
    }
  });
});
