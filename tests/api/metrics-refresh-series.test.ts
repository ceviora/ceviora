/**
 * GET /api/metrics registers ceviora_auth_refresh_total on the scrape itself (ADR-0027): the series are at 0 in the
 * first response, before any refresh. This file never imports refresh-metrics, so it fails if the route stops loading it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const SCRAPE = 'c'.repeat(64);
let saved: string | undefined;

vi.mock('@/app/lib/prisma', () => ({
  prisma: { user: { findUnique: async () => null } },
}));
vi.mock('@/app/lib/supply-chain/metrics', () => ({
  refreshOsvSyncMetrics: async () => {},
  refreshRematchMetrics: async () => {},
  refreshNotificationMetrics: async () => {},
  refreshGithubAppSyncMetrics: async () => {},
  refreshGithubInstallationListMetrics: async () => {},
  refreshGithubWorkflowScanMetrics: async () => {},
  refreshGithubWorkflowWaitMetrics: async () => {},
}));
vi.mock('@/app/lib/audit/retention', () => ({
  refreshAuditRetentionMetrics: async () => {},
}));
vi.mock('@/app/lib/news/feed-metrics', () => ({
  refreshNewsFeedMetrics: async () => {},
}));

beforeEach(() => {
  saved = process.env['METRICS_SCRAPE_TOKEN'];
  process.env['METRICS_SCRAPE_TOKEN'] = SCRAPE;
  vi.resetModules();
});
afterEach(() => {
  if (saved === undefined) delete process.env['METRICS_SCRAPE_TOKEN'];
  else process.env['METRICS_SCRAPE_TOKEN'] = saved;
});

describe('GET /api/metrics: the refresh counter', () => {
  it('has every series at 0 in the first scrape', async () => {
    const { GET } = await import('@/app/api/metrics/route');
    const res = await GET(
      new NextRequest('http://localhost:33000/api/metrics', {
        headers: { host: 'localhost:33000', authorization: `Bearer ${SCRAPE}` },
      })
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    for (const result of ['ok', 'reuse', 'raced', 'error']) {
      expect(text).toMatch(
        new RegExp(
          `^ceviora_auth_refresh_total\\{[^}]*result="${result}"[^}]*\\} 0$`,
          'm'
        )
      );
    }
  });
});
