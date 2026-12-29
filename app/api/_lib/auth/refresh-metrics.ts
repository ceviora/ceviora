/**
 * `ceviora_auth_refresh_total{result}`: how each POST /api/auth/refresh ended (ADR-0027). `reuse` is the one to alert
 * on: a rotated-away refresh token came back after the race window. `ceviora_auth_refresh_waited_total` (no label)
 * counts the refreshes that waited for the next second because a sign-out fell in the same second. A metric of the registry is reused when this
 * module is evaluated twice. app/api/metrics/route.ts imports it, so the series exist from the first scrape.
 */
import { Counter } from 'prom-client';
import {
  metricsRegistry,
  registeredMetric,
} from '@/app/lib/monitoring/metrics';

const RESULTS = [
  'ok',
  'none',
  'invalid',
  'reuse',
  'raced',
  'revoked',
  'locked',
  'error',
] as const;

export type RefreshResult = (typeof RESULTS)[number];

const NAME = 'ceviora_auth_refresh_total';

const counter = registeredMetric(
  NAME,
  () =>
    new Counter<'result'>({
      name: NAME,
      help: 'Session refreshes by result (ok, none, invalid, reuse, raced, revoked, locked, error)',
      labelNames: ['result'],
      registers: [metricsRegistry],
    })
);

// Every series starts at 0, so increase() sees the first `reuse` (a series that appears at 1 has no earlier sample)
for (const result of RESULTS) counter.inc({ result }, 0);

export function countRefresh(result: RefreshResult): void {
  counter.inc({ result });
}

const WAITED_NAME = 'ceviora_auth_refresh_waited_total';

const waited = registeredMetric(
  WAITED_NAME,
  () =>
    new Counter({
      name: WAITED_NAME,
      help: 'Session refreshes that waited for the next second because they fell in the second of a sign-out cut-off',
      registers: [metricsRegistry],
    })
);
waited.inc(0);

export function countRefreshWaited(): void {
  waited.inc();
}
