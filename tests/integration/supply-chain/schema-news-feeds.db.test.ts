// @vitest-environment node
/**
 * The feed-management columns of security_news_sources against a real PostgreSQL: all nullable with no default, and
 * the existing columns keep their behaviour.
 *
 *   docker run -d --name sc-it-pg -e POSTGRES_PASSWORD=pw -e POSTGRES_DB=t -p 127.0.0.1:39778:5432 pgvector/pgvector:pg16
 *   DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t pnpm exec prisma db push
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/schema-news-feeds.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const tag = `nf-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

describe.skipIf(!url)('news feed columns against PostgreSQL', () => {
  let db: PrismaClient;
  let seq = 0;
  const source = (extra: Record<string, unknown> = {}) =>
    db.securityNewsSource.create({
      data: { name: `${tag}-${++seq}`, type: 'RSS', ...extra },
    });

  beforeAll(async () => {
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 5 });
  });
  afterAll(async () => {
    if (!db) return;
    await db.securityNewsSource.deleteMany({
      where: { name: { startsWith: tag } },
    });
    await db.$disconnect();
  });

  it('leaves the new columns null on a row that does not set them', async () => {
    const row = await source();
    expect(row).toMatchObject({
      registeredAt: null,
      lastSuccessAt: null,
      lastFetchStatus: null,
      lastFetchError: null,
      lastItemCount: null,
    });
  });

  it('reads back what a feed management write stores', async () => {
    const at = new Date('2026-11-13T01:02:03.000Z');
    const row = await source({
      url: 'https://example.com/feed.xml',
      registeredAt: at,
      lastSuccessAt: at,
      lastFetchStatus: 'ok',
      lastItemCount: 0,
    });
    const found = await db.securityNewsSource.findUniqueOrThrow({
      where: { id: row.id },
    });
    expect(found.registeredAt).toEqual(at);
    expect(found.lastSuccessAt).toEqual(at);
    expect(found.lastFetchStatus).toBe('ok');
    expect(found.lastItemCount).toBe(0);
    expect(found.lastFetchError).toBeNull();

    const failed = await db.securityNewsSource.update({
      where: { id: row.id },
      data: { lastFetchStatus: 'error', lastFetchError: 'http-status:404' },
    });
    expect(failed.lastFetchStatus).toBe('error');
    expect(failed.lastFetchError).toBe('http-status:404');
    expect(failed.lastSuccessAt).toEqual(at);
  });

  it('can clear a new column back to null', async () => {
    const row = await source({ lastFetchStatus: 'ok', lastItemCount: 3 });
    const cleared = await db.securityNewsSource.update({
      where: { id: row.id },
      data: { lastFetchStatus: null, lastItemCount: null },
    });
    expect(cleared.lastFetchStatus).toBeNull();
    expect(cleared.lastItemCount).toBeNull();
  });

  it('limits the length of the status and the error code', async () => {
    const ok = await source({
      lastFetchStatus: 's'.repeat(16),
      lastFetchError: 'e'.repeat(64),
    });
    expect(ok.lastFetchError).toHaveLength(64);
    await expect(
      source({ lastFetchError: 'e'.repeat(65) })
    ).rejects.toMatchObject({ code: 'P2000' });
    await expect(
      source({ lastFetchStatus: 's'.repeat(17) })
    ).rejects.toMatchObject({ code: 'P2000' });
  });

  it('does not index or constrain the new columns', async () => {
    const [a, b] = await Promise.all([
      source({ lastFetchStatus: 'ok', lastFetchError: 'x' }),
      source({ lastFetchStatus: 'ok', lastFetchError: 'x' }),
    ]);
    expect(a.id).not.toBe(b.id);
    const idx = await db.$queryRaw<{ indexdef: string }[]>`
      SELECT indexdef FROM pg_indexes WHERE tablename = 'security_news_sources'`;
    const defs = idx.map(i => i.indexdef).join('\n');
    for (const col of [
      'registeredAt',
      'lastSuccessAt',
      'lastFetchStatus',
      'lastFetchError',
      'lastItemCount',
    ]) {
      expect(defs).not.toContain(col);
    }
  });

  it('keeps the existing columns and their defaults', async () => {
    const lastFetchedAt = new Date('2026-11-12T00:00:00.000Z');
    const row = await source({
      url: 'https://example.com/a',
      lastFetchedAt,
    });
    expect(row).toMatchObject({
      url: 'https://example.com/a',
      isActive: true,
    });
    expect(row.lastFetchedAt).toEqual(lastFetchedAt);
    await expect(
      db.securityNewsSource.create({ data: { name: row.name, type: 'RSS' } })
    ).rejects.toMatchObject({ code: 'P2002' });
    const plain = await source();
    expect(plain.lastFetchedAt).toBeNull();
    expect(plain.updatedAt).toBeInstanceOf(Date);
  });

  it('no longer has the unused apiKey, fetchInterval and settings columns', async () => {
    const rows = await db.$queryRaw<{ column_name: string }[]>`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'security_news_sources'`;
    const names = rows.map(r => r.column_name);
    expect(names).toContain('lastFetchedAt');
    for (const dropped of ['apiKey', 'fetchInterval', 'settings'])
      expect(names).not.toContain(dropped);
  });
});
