/**
 * The notice run that follows a manual registration (ADR-0024): one job on the vendor incident queue that only creates
 * and delivers the notices, so the teams see a `suspected` incident now rather than at the next 30-minute run. The API
 * never creates notices itself (one path creates them: the worker). Put only while the job is on (otherwise no worker
 * would take it and it would stay in Redis). A queue that cannot be reached is logged and ignored: the registration has
 * committed, and the regular run picks the incident up.
 */
import { logger } from '@/app/lib/monitoring/logger';
import { withTimeout } from '@/app/lib/news/with-timeout';
import { vendorIncidentFlags } from './flags';

export const ENQUEUE_TIMEOUT_MS = 3000;

/** `queued`: the notice run is on its way; `scheduled`: it could not be put, the next regular run does it; `disabled`: the job is off. */
export type EnqueuedNoticeRun = 'queued' | 'scheduled' | 'disabled';

export async function enqueueNoticeRun(
  env: NodeJS.ProcessEnv = process.env
): Promise<EnqueuedNoticeRun> {
  if (!vendorIncidentFlags(env).job) return 'disabled';
  try {
    // loaded here, not at import: importing a route must not touch Redis
    const [{ getQueueManager }, { VENDOR_INCIDENT_QUEUE }] = await Promise.all([
      import('@/app/api/_lib/queue/manager'),
      import('@/app/workers/vendor-incident-worker'),
    ]);
    await withTimeout(
      getQueueManager()
        .getQueue(VENDOR_INCIDENT_QUEUE)
        .add(
          'vendor-incident-notify',
          { stages: 'notify' },
          {
            removeOnComplete: { count: 30 },
            removeOnFail: { age: 7 * 24 * 3600 },
            // a run that loses the lock to a regular run throws, and is tried again a little later
            attempts: 3,
            backoff: { type: 'fixed', delay: 20_000 },
          }
        ),
      ENQUEUE_TIMEOUT_MS,
      () => new Error('enqueue timeout')
    );
    return 'queued';
  } catch (error) {
    logger.warn('[vendor-incidents] could not enqueue the notice run', {
      error: error instanceof Error ? error.message : String(error),
    });
    return 'scheduled';
  }
}
