/**
 * Metrics of the GitHub App sync (ADR-0026 section 7): what the syncs ended in (a counter of the worker process, which
 * is not scraped; the log carries the same). The queue gauges (how many repositories wait, how old the oldest mark is)
 * are derived from the database at scrape time, see `refreshGithubAppSyncMetrics` in
 * app/lib/supply-chain/metrics.ts. A metric of the registry is reused when this module is evaluated twice.
 */
import { Counter } from 'prom-client';
import {
  metricsRegistry,
  registeredMetric,
} from '@/app/lib/monitoring/metrics';

const metric = registeredMetric;

export const githubSyncResults = metric(
  'ceviora_github_app_sync_results_total',
  () =>
    new Counter({
      name: 'ceviora_github_app_sync_results_total',
      help: 'Repository syncs of the GitHub App by result (synced, unchanged, failed, busy, ineligible, throttled, crashed)',
      labelNames: ['result'],
      registers: [metricsRegistry],
    })
);
