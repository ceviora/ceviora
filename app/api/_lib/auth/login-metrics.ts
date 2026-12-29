/**
 * `ceviora_auth_login_busy_total` (no label): the logins refused with a 503 because the password check budget was full
 * (ADR-0027 section 3). A steady increase is a flood of logins, or a limit set too low. A metric of the registry is reused
 * when this module is evaluated twice. app/api/metrics/route.ts imports it, so the series exists from the first scrape.
 */
import { Counter } from 'prom-client';
import {
  metricsRegistry,
  registeredMetric,
} from '@/app/lib/monitoring/metrics';

const NAME = 'ceviora_auth_login_busy_total';

const busy = registeredMetric(
  NAME,
  () =>
    new Counter({
      name: NAME,
      help: 'Logins refused with a 503 because the password check budget was full',
      registers: [metricsRegistry],
    })
);
busy.inc(0);

export function countLoginBusy(): void {
  busy.inc();
}
