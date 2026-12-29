/**
 * Prometheus Metrics Registry and Core Metrics
 * Provides centralized metrics collection for the Ceviora platform
 */

import {
  register,
  Registry,
  Counter,
  Histogram,
  Gauge,
  type CounterConfiguration,
  type GaugeConfiguration,
  type HistogramConfiguration,
} from 'prom-client';

// dist/server.js (bundled from server.ts) and each Next.js route chunk load this module as separate instances. A
// metric object created per instance means what server.ts writes (websocket connections, the ignored forwarded
// header, CPU and memory) never reaches the registry /api/metrics reads. Each metric below
// is therefore created once per process, kept in a store on globalThis, and registered in the registry of every
// instance that asks for it. The registry itself stays per instance (tests that reset modules get a clean one).
const STORE_KEY = Symbol.for('ceviora.metrics.shared');
const globalStore = globalThis as {
  [STORE_KEY]?: Map<
    string,
    Counter<string> | Gauge<string> | Histogram<string>
  >;
};
const sharedMetrics = (globalStore[STORE_KEY] ??= new Map());

export const metricsRegistry = new Registry();

/**
 * The metric of `metricsRegistry` named `name`, or a new one made by `create` (which must register it there). A module
 * evaluated again within the same instance of this file (dev hot reload) then shares one metric instead of throwing on
 * the name. It does not reach across instances: a metric written from server.ts (dist/server.js) must use the
 * globalThis store (`counter()` / `gauge()` below) to be seen by /api/metrics.
 */
export function registeredMetric<T>(name: string, create: () => T): T {
  return (metricsRegistry.getSingleMetric(name) as T | undefined) ?? create();
}

// Set default labels for all metrics
metricsRegistry.setDefaultLabels({
  app: 'ceviora',
  env: process.env.NODE_ENV || 'development',
});

// The key carries the settings that fix a metric's shape, so a changed label list or bucket list (a hot reload in
// development) creates a new object instead of reusing the old one.
function shapeKey(config: {
  name: string;
  labelNames?: readonly string[];
  buckets?: readonly number[];
}): string {
  return JSON.stringify([
    config.name,
    [...(config.labelNames ?? [])].sort(),
    config.buckets ?? null,
  ]);
}

function shared<M extends Counter<string> | Gauge<string> | Histogram<string>>(
  config: {
    name: string;
    labelNames?: readonly string[];
    buckets?: readonly number[];
  },
  create: () => M
): M {
  const key = shapeKey(config);
  let metric = sharedMetrics.get(key) as M | undefined;
  if (!metric) {
    metric = create();
    sharedMetrics.set(key, metric);
  }
  if (!metricsRegistry.getSingleMetric(config.name))
    metricsRegistry.registerMetric(metric);
  return metric;
}

function counter<T extends string>(config: CounterConfiguration<T>) {
  return shared(config, () => new Counter({ ...config, registers: [] }));
}

function gauge<T extends string>(config: GaugeConfiguration<T>) {
  return shared(config, () => new Gauge({ ...config, registers: [] }));
}

function histogram<T extends string>(config: HistogramConfiguration<T>) {
  return shared(config, () => new Histogram({ ...config, registers: [] }));
}

/**
 * HTTP Request Metrics (RED Pattern)
 */

// Rate: Total number of requests
export const httpRequestsTotal = counter({
  name: 'http_requests_total',
  help: 'Total number of HTTP requests',
  labelNames: ['method', 'route', 'status_code'],
  registers: [metricsRegistry],
});

// Errors: Total number of errors
export const httpRequestErrors = counter({
  name: 'http_request_errors_total',
  help: 'Total number of HTTP request errors',
  labelNames: ['method', 'route', 'error_type'],
  registers: [metricsRegistry],
});

// Duration: Request duration histogram
export const httpRequestDuration = histogram({
  name: 'http_request_duration_seconds',
  help: 'HTTP request duration in seconds',
  labelNames: ['method', 'route', 'status_code'],
  buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
  registers: [metricsRegistry],
});

/**
 * Business Metrics - Crawler
 */

// Crawler execution count
export const crawlerExecutions = counter({
  name: 'ceviora_crawler_executions_total',
  help: 'Total number of crawler executions',
  labelNames: ['source', 'status'],
  registers: [metricsRegistry],
});

// Items crawled
export const itemsCrawled = counter({
  name: 'ceviora_items_crawled_total',
  help: 'Total number of items crawled',
  labelNames: ['source', 'status'],
  registers: [metricsRegistry],
});

// Crawler duration
export const crawlerDuration = histogram({
  name: 'ceviora_crawler_duration_seconds',
  help: 'Duration of crawler executions',
  labelNames: ['source'],
  buckets: [1, 5, 10, 30, 60, 120, 300, 600],
  registers: [metricsRegistry],
});

// Set from the database when /api/metrics is scraped (app/lib/news/feed-metrics.ts): the crawler runs in the worker,
// which is not scraped. 0 means nothing is fetched.
export const newsFeedsConfigured = gauge({
  name: 'ceviora_news_feeds_configured',
  help: 'Number of registered, active RSS feeds',
  registers: [metricsRegistry],
});

// The last scheduled RSS job (not the job for one new feed) that completed, from job_queue; 0 when none did
export const newsRssLastCompleted = gauge({
  name: 'ceviora_news_rss_last_completed_timestamp_seconds',
  help: 'Unix time of the last completed scheduled RSS job',
  registers: [metricsRegistry],
});

export const newsFeedsStale = gauge({
  name: 'ceviora_news_feeds_stale',
  help: 'Number of registered, active feeds whose lastSuccessAt has not advanced for 24 hours or more',
  registers: [metricsRegistry],
});

// Crawler errors
export const crawlerErrorsTotal = counter({
  name: 'ceviora_crawler_errors_total',
  help: 'Total number of errors encountered by crawlers',
  labelNames: ['source', 'error_type'],
  registers: [metricsRegistry],
});

/**
 * Database Metrics
 */

// Database query duration
export const dbQueryDuration = histogram({
  name: 'ceviora_db_query_duration_seconds',
  help: 'Database query duration',
  labelNames: ['operation', 'table'],
  buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1],
  registers: [metricsRegistry],
});

// Database timeouts (statement_timeout 57014 / lock_timeout 55P03), counted where the Prisma client logs them
export const dbTimeoutsTotal = counter({
  name: 'ceviora_db_timeouts_total',
  help: 'Database statements cancelled by statement_timeout or lock_timeout',
  labelNames: ['kind', 'model'],
  registers: [metricsRegistry],
});

// Database connection pool
export const dbConnectionPool = gauge({
  name: 'ceviora_db_connections',
  help: 'Database connection pool status',
  labelNames: ['state'],
  registers: [metricsRegistry],
});

/**
 * WebSocket Metrics
 */

// Active WebSocket connections
export const wsConnections = gauge({
  name: 'ceviora_websocket_connections',
  help: 'Number of active WebSocket connections',
  labelNames: ['namespace'],
  registers: [metricsRegistry],
});

// Requests that carried x-forwarded-for while TRUSTED_PROXY_HOPS=0 (a proxy is in front but not configured, or a spoof attempt)
export const forwardedHeaderIgnored = counter({
  name: 'ceviora_forwarded_header_ignored_total',
  help: 'Requests with x-forwarded-for ignored because TRUSTED_PROXY_HOPS=0',
  registers: [metricsRegistry],
});

/**
 * Queue Metrics (BullMQ)
 */

// Jobs added to queues
export const queueJobsAdded = counter({
  name: 'ceviora_queue_jobs_added_total',
  help: 'Total number of jobs added to queues',
  labelNames: ['queue_name', 'job_type'],
  registers: [metricsRegistry],
});

// Jobs completed successfully
export const queueJobsCompleted = counter({
  name: 'ceviora_queue_jobs_completed_total',
  help: 'Total number of jobs completed successfully',
  labelNames: ['queue_name', 'job_type'],
  registers: [metricsRegistry],
});

// Jobs failed
export const queueJobsFailed = counter({
  name: 'ceviora_queue_jobs_failed_total',
  help: 'Total number of jobs that failed',
  labelNames: ['queue_name', 'job_type', 'error_type'],
  registers: [metricsRegistry],
});

// Jobs stalled (picked up but not completed)
export const queueJobsStalled = counter({
  name: 'ceviora_queue_jobs_stalled_total',
  help: 'Total number of jobs that stalled',
  labelNames: ['queue_name', 'job_type'],
  registers: [metricsRegistry],
});

// Current queue sizes
export const queueSize = gauge({
  name: 'ceviora_queue_size',
  help: 'Current number of jobs in queue by status',
  labelNames: ['queue_name', 'status'],
  registers: [metricsRegistry],
});

// Job processing duration
export const queueJobDuration = histogram({
  name: 'ceviora_queue_job_duration_seconds',
  help: 'Time taken to process queue jobs',
  labelNames: ['queue_name', 'job_type', 'status'],
  buckets: [0.1, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300],
  registers: [metricsRegistry],
});

// Queue processing rate (jobs per second)
export const queueProcessingRate = gauge({
  name: 'ceviora_queue_processing_rate',
  help: 'Queue processing rate (jobs per second)',
  labelNames: ['queue_name'],
  registers: [metricsRegistry],
});

// Worker utilization
export const queueWorkerUtilization = gauge({
  name: 'ceviora_queue_worker_utilization',
  help: 'Worker utilization percentage (active workers / total workers)',
  labelNames: ['queue_name'],
  registers: [metricsRegistry],
});

// Queue health status
export const queueHealthStatus = gauge({
  name: 'ceviora_queue_health_status',
  help: 'Queue health status (1 = healthy, 0 = unhealthy)',
  labelNames: ['queue_name'],
  registers: [metricsRegistry],
});

/**
 * System Metrics
 */

// Memory usage
export const memoryUsage = gauge({
  name: 'ceviora_memory_usage_bytes',
  help: 'Process memory usage',
  labelNames: ['type'],
  registers: [metricsRegistry],
});

// CPU usage
export const cpuUsage = gauge({
  name: 'ceviora_cpu_usage_percent',
  help: 'Process CPU usage percentage',
  registers: [metricsRegistry],
});

// CPU percent is the CPU time used since the previous sample divided by the wall time between the two samples
// (100 = one core fully busy). The first sample covers the whole life of the process.
let lastCpu: NodeJS.CpuUsage = { user: 0, system: 0 };
// A monotonic clock (performance.now), so a wall-clock step does not distort the interval.
let lastCpuAt = performance.now() - process.uptime() * 1000;

/**
 * Helper function to update system metrics
 */
export function updateSystemMetrics(now: number = performance.now()) {
  const memUsage = process.memoryUsage();
  memoryUsage.set({ type: 'rss' }, memUsage.rss);
  memoryUsage.set({ type: 'heap_total' }, memUsage.heapTotal);
  memoryUsage.set({ type: 'heap_used' }, memUsage.heapUsed);
  memoryUsage.set({ type: 'external' }, memUsage.external);

  const cpu = process.cpuUsage();
  const elapsedMs = now - lastCpuAt;
  if (elapsedMs > 0) {
    const usedMs =
      (cpu.user - lastCpu.user + (cpu.system - lastCpu.system)) / 1000;
    cpuUsage.set(Math.max(0, (usedMs / elapsedMs) * 100));
    lastCpu = cpu;
    lastCpuAt = now;
  }
}

/**
 * Start periodic system metrics collection
 */
export function startMetricsCollection() {
  // Update system metrics every 10 seconds
  setInterval(updateSystemMetrics, 10000);

  // Initial update
  updateSystemMetrics();
}

/**
 * Export registry for metrics endpoint
 */
export default metricsRegistry;
