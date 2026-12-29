// @vitest-environment node
/**
 * GET /api/metrics counts the news-feed gauges from PostgreSQL. No crawler runs in this process (the worker is not
 * scraped), so a feed whose last success is 25 hours old must show up as ceviora_news_feeds_stale 1 all the same.
 * Run it on a database of its own: it deletes every security_news_sources row before each test.
 *
 *   docker exec disc-it-pg psql -U postgres -c "CREATE DATABASE nf_metrics"
 *   DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/nf_metrics pnpm exec prisma db push
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/nf_metrics DATABASE_URL=<same> pnpm exec vitest run --no-file-parallelism tests/integration/news/news-feed-metrics.db.test.ts
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { NextRequest } from 'next/server';
import type { PrismaClient } from '@/lib/generated/prisma/client';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const TOKEN = 'm'.repeat(64);
const HOUR = 3_600_000;

describe.skipIf(!url)('news feed gauges on /api/metrics (PostgreSQL)', () => {
  let db: PrismaClient;
  let GET: (r: NextRequest) => Promise<Response>;
  let seq = 0;
  const ago = (hours: number) => new Date(Date.now() - hours * HOUR);
  const feed = (extra: Record<string, unknown> = {}) =>
    db.securityNewsSource.create({
      data: {
        name: `nfm-${Date.now()}-${++seq}`,
        type: 'RSS',
        url: `https://feeds.cisa.gov/nfm/${seq}.xml`,
        registeredAt: ago(100),
        lastSuccessAt: ago(1),
        ...extra,
      },
    });
  const scrape = async () => {
    const res = await GET(
      new NextRequest('http://localhost:33000/api/metrics', {
        headers: { authorization: `Bearer ${TOKEN}` },
      })
    );
    expect(res.status).toBe(200);
    return res.text();
  };

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    process.env['METRICS_SCRAPE_TOKEN'] = TOKEN;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 5 });
    ({ GET } = await import('@/app/api/metrics/route'));
  });
  beforeEach(async () => {
    await db.securityNewsSource.deleteMany({});
    await db.jobQueue.deleteMany({ where: { name: 'fetch_rss' } });
  });
  afterAll(async () => {
    await db.securityNewsSource.deleteMany({});
    await db.jobQueue.deleteMany({ where: { name: 'fetch_rss' } });
    await db.$disconnect();
  });

  it('shows ceviora_news_feeds_stale 1 for an active feed whose lastSuccessAt is 25 hours old', async () => {
    await feed({ lastSuccessAt: ago(25) });
    await feed();
    const body = await scrape();
    expect(body).toMatch(/^ceviora_news_feeds_stale(\{[^}]*\})? 1$/m);
    expect(body).toMatch(/^ceviora_news_feeds_configured(\{[^}]*\})? 2$/m);
  });

  it('is 0 when every feed succeeded within 24 hours', async () => {
    await feed({ lastSuccessAt: ago(23) });
    expect(await scrape()).toMatch(/^ceviora_news_feeds_stale(\{[^}]*\})? 0$/m);
  });

  it('counts a feed that never succeeded once 24 hours have passed since it was registered', async () => {
    await feed({ lastSuccessAt: null, registeredAt: ago(25) });
    await feed({ lastSuccessAt: null, registeredAt: ago(2) });
    expect(await scrape()).toMatch(/^ceviora_news_feeds_stale(\{[^}]*\})? 1$/m);
  });

  it('leaves out stopped feeds, legacy rows (registeredAt null) and non-RSS rows', async () => {
    await feed({ lastSuccessAt: ago(48), isActive: false });
    await feed({ lastSuccessAt: ago(48), registeredAt: null });
    await feed({ lastSuccessAt: ago(48), type: 'API' });
    const body = await scrape();
    expect(body).toMatch(/^ceviora_news_feeds_stale(\{[^}]*\})? 0$/m);
    expect(body).toMatch(/^ceviora_news_feeds_configured(\{[^}]*\})? 0$/m);
  });

  it('reports the last completed scheduled RSS job, and 0 when there is none', async () => {
    expect(await scrape()).toMatch(
      /^ceviora_news_rss_last_completed_timestamp_seconds(\{[^}]*\})? 0$/m
    );
    const at = new Date(Date.now() - 3 * HOUR);
    const job = (completedAt: Date, payload: object, status = 'COMPLETED') =>
      db.jobQueue.create({
        data: {
          name: 'fetch_rss',
          status: status as never,
          payload,
          completedAt,
        },
      });
    await job(new Date(at.getTime() - 5 * HOUR), {}); // an older scheduled run
    await job(at, {});
    await job(new Date(), { feedId: 'one-feed' }); // a job for one feed does not count
    await job(new Date(), {}, 'FAILED');
    const m = (await scrape()).match(
      /^ceviora_news_rss_last_completed_timestamp_seconds(?:\{[^}]*\})? (\d+)$/m
    );
    expect(Number(m?.[1])).toBe(Math.floor(at.getTime() / 1000));
  });
});
