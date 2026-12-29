/**
 * Prometheus Metrics Endpoint
 * Exposes application metrics for Prometheus scraping
 */

import { NextRequest, NextResponse } from 'next/server';
import metricsRegistry from '@/app/lib/monitoring/metrics';
import { logger } from '@/app/lib/monitoring/logger';
import { authorizeMetricsScrape } from '@/app/api/_lib/auth/metrics-auth';

/** Run one step of the scrape; a failure only logs, so the other steps and the response are not lost. */
async function step(failure: string, run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (error) {
    logger.warn(failure, { metadata: { error: (error as Error).message } });
  }
}

/**
 * GET /api/metrics
 * Returns Prometheus-formatted metrics.
 * Requires the scrape token (METRICS_SCRAPE_TOKEN as a Bearer token) or an ADMIN session.
 */
export async function GET(request: NextRequest) {
  const denied = await authorizeMetricsScrape(request);
  if (denied) return denied;
  try {
    // The OSV sync and the notification worker run in the worker process, which is not scraped: take their series
    // from the database. Each refresh is on its own, so one that fails leaves only its own series as they were
    const refresh = (
      what: string,
      run: (
        db: typeof import('@/app/lib/prisma').prisma,
        m: typeof import('@/app/lib/supply-chain/metrics')
      ) => Promise<void>
    ) =>
      step(`${what} metrics refresh failed`, async () => {
        const [{ prisma }, m] = await Promise.all([
          import('@/app/lib/prisma'),
          import('@/app/lib/supply-chain/metrics'),
        ]);
        await run(prisma, m);
      });
    await refresh('OSV sync', (db, m) => m.refreshOsvSyncMetrics(db));
    await refresh('Re-match', (db, m) => m.refreshRematchMetrics(db));
    await refresh('Notification delivery', (db, m) =>
      m.refreshNotificationMetrics(db)
    );
    // The GitHub App sync queue (waiting repositories, age of the oldest mark): the sync is in the worker too
    await refresh('GitHub App sync', (db, m) =>
      m.refreshGithubAppSyncMetrics(db)
    );
    // The installations waiting for their repository list (age of the oldest mark)
    await refresh('GitHub App installation list', (db, m) =>
      m.refreshGithubInstallationListMetrics(db)
    );
    // The workflow check's statuses (ADR-0028 section 6)
    await refresh('GitHub App workflow check', (db, m) =>
      m.refreshGithubWorkflowScanMetrics(db)
    );
    // The repositories whose workflow check waits after an error or a partial run, once they are due again
    await refresh('GitHub App workflow wait', (db, m) =>
      m.refreshGithubWorkflowWaitMetrics(db)
    );
    // ceviora_auth_refresh_total exists with every series at 0 from the first scrape, not from the first refresh, so
    // increase() counts the first reuse of a process (ADR-0027). Loaded here like the others: a failure only logs
    await step('Refresh metrics registration failed', async () => {
      await import('@/app/api/_lib/auth/refresh-metrics');
    });
    // ceviora_auth_login_busy_total: the logins refused because the password check budget was full (ADR-0027)
    await step('Login metrics registration failed', async () => {
      await import('@/app/api/_lib/auth/login-metrics');
    });
    // ceviora_auth_password_hasher_unavailable_total{reason}: password checks the bcrypt threads could not answer (ADR-0027)
    await step('Password hasher metrics registration failed', async () => {
      await import('@/app/lib/auth/password-hasher');
    });
    // ceviora_rate_limit_fallback_total{limiter}: the rate-limit checks counted in memory because Redis failed
    await step('Rate limit metrics registration failed', async () => {
      await import('@/app/api/_lib/middleware/redis-window');
    });
    // How far audit_logs is past its retention (the retention job is in the worker too)
    await step('Audit retention metrics refresh failed', async () => {
      const [{ prisma }, { refreshAuditRetentionMetrics }] = await Promise.all([
        import('@/app/lib/prisma'),
        import('@/app/lib/audit/retention'),
      ]);
      await refreshAuditRetentionMetrics(prisma);
    });
    // How far notification_logs and team_invitations are past their retention (the retention job is in the worker too)
    await step('Contact data retention metrics refresh failed', async () => {
      const [{ prisma }, { refreshContactDataMetrics }] = await Promise.all([
        import('@/app/lib/prisma'),
        import('@/app/lib/teams/contact-data-retention'),
      ]);
      await refreshContactDataMetrics(prisma);
    });
    // The outbox of the Slack and webhook notifications (ADR-0031): the worker is not scraped, so the gauges are read here
    await step('External notify metrics refresh failed', async () => {
      const [{ prisma }, { refreshExternalNotifyMetrics }] = await Promise.all([
        import('@/app/lib/prisma'),
        import('@/app/lib/notifications/external-metrics'),
      ]);
      await refreshExternalNotifyMetrics(prisma);
    });
    // The news-feed gauges: the crawler is in the worker too. A failed count leaves the gauges as they were
    await step('News feed metrics refresh failed', async () => {
      const [{ prisma }, { refreshNewsFeedMetrics }] = await Promise.all([
        import('@/app/lib/prisma'),
        import('@/app/lib/news/feed-metrics'),
      ]);
      await refreshNewsFeedMetrics(prisma);
    });
    // Get metrics in Prometheus format
    const metrics = await metricsRegistry.metrics();

    // Return with proper content type for Prometheus
    return new NextResponse(metrics, {
      status: 200,
      headers: {
        'Content-Type': metricsRegistry.contentType,
        'Cache-Control': 'no-cache, no-store, must-revalidate',
      },
    });
  } catch (error) {
    logger.error('Error generating metrics:', error);
    return NextResponse.json(
      { error: 'Failed to generate metrics' },
      { status: 500 }
    );
  }
}
