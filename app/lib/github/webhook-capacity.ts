import { intEnv } from '@/lib/config/int-env';

/**
 * How many webhook deliveries one instance reads and handles at the same time (same shape as ci-check-capacity.ts).
 * A body is up to 5 MiB and the signature is checked only after it is read, so unauthenticated callers could tie up
 * memory and connections. This limit does not depend on any feature flag: a delivery over it is refused with 503 and
 * `Retry-After` before its body is read (GitHub redelivers on a failure).
 */
export const DEFAULT_WEBHOOK_MAX_CONCURRENCY = 8;
export const WEBHOOK_RETRY_AFTER_SECONDS = 5;

/** `GITHUB_WEBHOOK_MAX_CONCURRENCY`; anything that is not a positive integer falls back to the default (warned once). */
export function webhookMaxConcurrency(
  env: NodeJS.ProcessEnv = process.env
): number {
  return intEnv(
    {
      name: 'GITHUB_WEBHOOK_MAX_CONCURRENCY',
      min: 1,
      fallback: DEFAULT_WEBHOOK_MAX_CONCURRENCY,
    },
    env
  );
}

let inFlight = 0;

/** A slot, or null when every slot is taken. The caller calls the returned function once, in a `finally`. */
export function tryAcquireWebhookSlot(
  max: number = webhookMaxConcurrency()
): (() => void) | null {
  if (inFlight >= max) return null;
  inFlight++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    inFlight--;
  };
}

/** For tests: slots in use now. */
export function webhookInFlight(): number {
  return inFlight;
}
