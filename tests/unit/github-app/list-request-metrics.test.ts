// @vitest-environment node
/**
 * Observing the repository list (TPA-2 of the list request, 2026-11-18): the age of the oldest installation mark that
 * waits for its list, and the count of the teams' requests by outcome, so a manual recovery that hides missing webhooks
 * shows up in the metrics.
 */
import { markClientIpHeadersTrusted } from '@/lib/client-ip-header';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('@/app/lib/monitoring/logger', () => {
  const log = { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
  return { logger: log, authLogger: log };
});
let answer: unknown = { ok: true, requested: true };
vi.mock('@/app/lib/github/connections', () => ({
  requestRepositoryList: async () => answer,
}));
vi.mock('@/app/lib/prisma', () => ({ prisma: {} }));
vi.mock('@/app/lib/supply-chain/management-http', async importOriginal => {
  const real =
    await importOriginal<
      typeof import('@/app/lib/supply-chain/management-http')
    >();
  return {
    ...real,
    authenticate: async () => ({
      user: { id: 'u-1', email: 'u@example.test', role: 'USER' },
    }),
  };
});

import { metricsRegistry } from '@/app/lib/monitoring/metrics';
import {
  githubInstallationListOldestMarkAge,
  githubListRequests,
  refreshGithubInstallationListMetrics,
} from '@/app/lib/supply-chain/metrics';

// Requests here stand in for ones that passed server.ts, which marks the process as normalizing client headers.
markClientIpHeadersTrusted();

const NOW = new Date('2026-11-18T12:00:00Z');
const gaugeValue = async () =>
  (await githubInstallationListOldestMarkAge.get()).values[0]?.value;
const requests = async (outcome: string) =>
  (await githubListRequests.get()).values.find(
    v => v.labels['outcome'] === outcome
  )?.value ?? 0;

afterEach(() => {
  answer = { ok: true, requested: true };
});

describe('the installation list gauge', () => {
  it('is the age of the oldest mark of a listable installation', async () => {
    const aggregate = vi.fn(async () => ({
      _min: { repositoriesSyncRequestedAt: new Date(NOW.getTime() - 120_000) },
    }));
    await refreshGithubInstallationListMetrics(
      { githubInstallation: { aggregate } } as never,
      NOW
    );
    expect(await gaugeValue()).toBe(120);
    const where = (aggregate.mock.calls[0] as unknown as [{ where: object }])[0]
      .where;
    expect(where).toMatchObject({
      removedAt: null,
      team: { isActive: true, deletedAt: null },
      repositoriesSyncRequestedAt: { not: null },
    });
    // a suspended installation is listed too (the mark may be its unsuspend): not the narrower SYNCABLE_INSTALLATION
    expect(where).not.toHaveProperty('suspendedAt');
  });

  it('is 0 when no installation waits, and is left as it was when the query fails', async () => {
    await refreshGithubInstallationListMetrics(
      {
        githubInstallation: {
          aggregate: async () => ({
            _min: { repositoriesSyncRequestedAt: null },
          }),
        },
      } as never,
      NOW
    );
    expect(await gaugeValue()).toBe(0);
    githubInstallationListOldestMarkAge.set(7);
    await expect(
      refreshGithubInstallationListMetrics(
        {
          githubInstallation: {
            aggregate: async () => {
              throw new Error('down');
            },
          },
        } as never,
        NOW
      )
    ).rejects.toThrow('down');
    expect(await gaugeValue()).toBe(7);
  });

  it('is registered for the scrape', () => {
    expect(
      metricsRegistry.getSingleMetric(
        'ceviora_github_app_installation_list_oldest_mark_age_seconds'
      )
    ).toBeDefined();
  });
});

describe('the list request counter', () => {
  const post = async () => {
    const { POST } =
      await import('@/app/api/github/installations/[id]/sync/route');
    return POST(
      new NextRequest(
        'http://localhost:33000/api/github/installations/x/sync',
        { method: 'POST', headers: { 'x-ceviora-client-ip': '198.51.100.95' } }
      ),
      {
        params: Promise.resolve({ id: '11111111-1111-4111-8111-111111111111' }),
      }
    );
  };

  it('counts a set mark as requested and a repeated one as already, and a refusal not at all', async () => {
    const before = {
      requested: await requests('requested'),
      already: await requests('already'),
    };
    expect((await post()).status).toBe(202);
    answer = { ok: true, requested: false };
    expect((await post()).status).toBe(202);
    answer = { ok: false, reason: 'forbidden' };
    expect((await post()).status).toBe(403);
    expect(await requests('requested')).toBe(before.requested + 1);
    expect(await requests('already')).toBe(before.already + 1);
  });

  it('answers a stopped sync with 409 SYNC_STOPPED, without the variable name, and counts it as stopped', async () => {
    const before = await requests('stopped');
    answer = { ok: false, reason: 'stopped' };
    const res = await post();
    expect(res.status).toBe(409);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({
      error: 'The repository sync is stopped',
      code: 'SYNC_STOPPED',
    });
    expect(text).not.toContain('GITHUB_APP');
    expect(await requests('stopped')).toBe(before + 1);
  });
});

describe('the gauge is scraped and alerted on', () => {
  it('/api/metrics refreshes it, and CevioraGithubAppSyncBehind watches it', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const { parse } = await import('yaml');
    const route = readFileSync(
      resolve(__dirname, '../../../app/api/metrics/route.ts'),
      'utf8'
    );
    expect(route).toContain('refreshGithubInstallationListMetrics(db)');
    const rules = parse(
      readFileSync(
        resolve(
          __dirname,
          '../../../config/prometheus-supply-chain-alerts.yml'
        ),
        'utf8'
      )
    ) as { groups: Array<{ rules: Array<{ alert?: string; expr?: string }> }> };
    const behind = rules.groups
      .flatMap(g => g.rules)
      .find(r => r.alert === 'CevioraGithubAppSyncBehind');
    expect(behind?.expr).toContain(
      'ceviora_github_app_installation_list_oldest_mark_age_seconds > 900'
    );
  });
});
