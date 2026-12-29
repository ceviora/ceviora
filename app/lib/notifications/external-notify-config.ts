/**
 * ADR-0031 section 4 (PR-B): the switch and the fixed numbers of the external notification (Slack and webhook) outbox.
 * No node imports and no connections here: the producer paths and the worker both read it.
 */
import { intEnv, type IntEnvSpec } from '@/lib/config/int-env';

export const EXTERNAL_NOTIFY_ENABLED_ENV = 'EXTERNAL_NOTIFY_ENABLED';
export const EXTERNAL_NOTIFY_QUEUE = 'external-notify';
export const EXTERNAL_JOB_DELIVER = 'deliver';
export const EXTERNAL_JOB_SWEEP = 'sweep';
/** The prefix of the id of an outbox row (`ext-<sha256>`): the sweep and the worker only touch rows that have it. */
export const OUTBOX_ID_PREFIX = 'ext-';
export const EXTERNAL_CONCURRENCY = 4;
/** 6 attempts in all, exponential back-off from 30 seconds (30 s, 1, 2, 4, 8 minutes between them). */
export const EXTERNAL_ATTEMPTS = 6;
export const EXTERNAL_BACKOFF_MS = 30_000;
/** A row still PENDING after this long is FAILED (`EXPIRED`): an alert this late is not sent without a person deciding. */
export const EXTERNAL_EXPIRY_MS = 24 * 60 * 60 * 1000;
export const EXTERNAL_SWEEP_EVERY_MS = 60 * 1000;
/** The sweep queues a PENDING row that has had no job for this long (the producer adds the job itself). */
export const EXTERNAL_SWEEP_GRACE_MS = 60 * 1000;
/** Rows read per page by the sweep (keyset on createdAt, id) */
export const EXTERNAL_SWEEP_BATCH = 200;
/** The most rows one sweep queues again: large enough for a backlog, small enough to bound one run. */
export const EXTERNAL_SWEEP_MAX_SPEC: IntEnvSpec = {
  name: 'EXTERNAL_NOTIFY_SWEEP_MAX',
  min: 1,
  max: 100_000,
  fallback: 10_000,
};
export const externalSweepMax = (
  env: NodeJS.ProcessEnv = process.env
): number => intEnv(EXTERNAL_SWEEP_MAX_SPEC, env);
/** After a queue add timed out, the producer leaves the adding to the sweep for this long (in this process). */
export const EXTERNAL_QUEUE_PAUSE_MS = 30_000;
/** How long the producer waits for Redis before it leaves the row to the sweep. */
export const EXTERNAL_ENQUEUE_TIMEOUT_MS = 3000;

/** Only the exact value `true` turns it on (default off). */
export function externalNotifyEnabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return (
    (env[EXTERNAL_NOTIFY_ENABLED_ENV] ?? '').trim().toLowerCase() === 'true'
  );
}
