// @vitest-environment node
/**
 * Constraints of the SaaS vendor tables (ADR-0024) against a real PostgreSQL: unique keys, foreign key actions and
 * column limits.
 *
 *   docker run -d --name sc-it-pg -e POSTGRES_PASSWORD=pw -e POSTGRES_DB=t -p 127.0.0.1:39778:5432 pgvector/pgvector:pg16
 *   DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t pnpm exec prisma db push
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/t pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/schema-vendors.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const tag = `sv-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

describe.skipIf(!url)('SaaS vendor tables against PostgreSQL', () => {
  let db: PrismaClient;
  let userId: string;
  let teamId: string;
  let vendorId: string;
  let sourceId: string;
  let seq = 0;

  const vendor = (slug = `${tag}-${++seq}`) =>
    db.saasVendor.create({ data: { slug, displayName: `Vendor ${slug}` } });
  const incident = (key: string, extra: Record<string, unknown> = {}) =>
    db.vendorIncident.create({
      data: {
        vendorId,
        sourceKind: 'vendor_official',
        sourceKey: key,
        sourceUrl: 'https://example.com/a',
        title: 'Security incident',
        publishedAt: new Date('2026-11-01T00:00:00Z'),
        confidence: 'confirmed',
        ...extra,
      },
    });
  const user = (name: string) =>
    db.user.create({
      data: { email: `${tag}-${name}@example.test`, passwordHash: 'x' },
    });

  beforeAll(async () => {
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 5 });
    userId = (await user('u1')).id;
    teamId = (await db.team.create({ data: { name: tag, slug: tag } })).id;
    vendorId = (await vendor()).id;
    sourceId = (
      await db.securityNewsSource.create({ data: { name: tag, type: 'RSS' } })
    ).id;
  });
  afterAll(async () => {
    if (!db) return;
    const teams = { where: { slug: { startsWith: tag } } };
    const teamIds = (await db.team.findMany(teams)).map(t => t.id);
    await db.vendorIncident.deleteMany({
      where: { vendor: { slug: { startsWith: tag } } },
    });
    await db.teamVendor.deleteMany({ where: { teamId: { in: teamIds } } });
    await db.saasVendor.deleteMany({ where: { slug: { startsWith: tag } } });
    await db.securityNews.deleteMany({ where: { sourceId } });
    await db.securityNewsSource.deleteMany({ where: { id: sourceId } });
    await db.team.deleteMany(teams);
    await db.user.deleteMany({ where: { email: { startsWith: tag } } });
    await db.$disconnect();
  });

  it('keeps a vendor slug unique and limits its length', async () => {
    const slug = `${tag}-dup`;
    await vendor(slug);
    await expect(vendor(slug)).rejects.toMatchObject({ code: 'P2002' });
    await expect(vendor(`${tag}-${'a'.repeat(70)}`)).rejects.toMatchObject({
      code: 'P2000',
    });
    await expect(
      db.saasVendor.create({
        data: { slug: `${tag}-dn`, displayName: 'd'.repeat(121) },
      })
    ).rejects.toMatchObject({ code: 'P2000' });
  });

  it('stores a team vendor once per (team, vendor) and removes it with the team (Cascade)', async () => {
    const v = await vendor();
    const t = await db.team.create({
      data: { name: `${tag}-t2`, slug: `${tag}-t2` },
    });
    await db.teamVendor.create({
      data: { teamId: t.id, vendorId: v.id, addedById: userId },
    });
    await expect(
      db.teamVendor.create({ data: { teamId: t.id, vendorId: v.id } })
    ).rejects.toMatchObject({ code: 'P2002' });
    await db.team.delete({ where: { id: t.id } });
    expect(await db.teamVendor.count({ where: { teamId: t.id } })).toBe(0);
  });

  it('sets addedById to NULL when the user is deleted (SetNull) and refuses to delete a vendor a team uses (Restrict)', async () => {
    const u = await user('u2');
    const v = await vendor();
    const tv = await db.teamVendor.create({
      data: { teamId, vendorId: v.id, addedById: u.id },
    });
    await db.user.delete({ where: { id: u.id } });
    expect(
      (await db.teamVendor.findUniqueOrThrow({ where: { id: tv.id } }))
        .addedById
    ).toBeNull();
    await expect(
      db.saasVendor.delete({ where: { id: v.id } })
    ).rejects.toMatchObject({ code: 'P2003' });
  });

  it('keeps an incident unique per (vendor, sourceKey) and limits title and sourceKey', async () => {
    await incident('k1');
    await expect(incident('k1')).rejects.toMatchObject({ code: 'P2002' });
    const other = await vendor();
    await expect(incident('k1', { vendorId: other.id })).resolves.toBeDefined();
    await expect(
      incident('k2', { title: 't'.repeat(301) })
    ).rejects.toMatchObject({ code: 'P2000' });
    await expect(incident('k'.repeat(256))).rejects.toMatchObject({
      code: 'P2000',
    });
    await expect(
      incident('k3', { title: 't'.repeat(300) })
    ).resolves.toBeDefined();
  });

  it('rejects an unknown source kind or confidence', async () => {
    // Prisma Client の検証で止まる（DB に届かない）
    await expect(
      incident('bad-kind', { sourceKind: 'status_page' })
    ).rejects.toMatchObject({ name: 'PrismaClientValidationError' });
    await expect(
      incident('bad-conf', { confidence: 'rumour' })
    ).rejects.toMatchObject({ name: 'PrismaClientValidationError' });
    // DB の列も enum 型で、不正な値を拒否する（22P02 invalid_text_representation）
    await expect(
      db.$executeRawUnsafe(`SELECT 'status_page'::vendor_incident_source_kind`)
    ).rejects.toThrow(/invalid input value for enum/);
  });

  it('sets newsId to NULL when the news row is deleted (SetNull)', async () => {
    const n = await db.securityNews.create({
      data: { title: 'n2', publishedAt: new Date(), sourceId },
    });
    const i = await incident('with-news', {
      sourceKind: 'news',
      confidence: 'suspected',
      newsId: n.id,
    });
    await db.securityNews.delete({ where: { id: n.id } });
    expect(
      (await db.vendorIncident.findUniqueOrThrow({ where: { id: i.id } }))
        .newsId
    ).toBeNull();
  });

  it('keeps a notice unique per (team, incident); Cascade from team and incident; SetNull for the acknowledging user', async () => {
    const t = await db.team.create({
      data: { name: `${tag}-t3`, slug: `${tag}-t3` },
    });
    const u = await user('u3');
    const i1 = await incident('n1');
    const i2 = await incident('n2');
    const n1 = await db.teamIncidentNotice.create({
      data: {
        teamId: t.id,
        incidentId: i1.id,
        acknowledgedAt: new Date(),
        acknowledgedById: u.id,
      },
    });
    await expect(
      db.teamIncidentNotice.create({
        data: { teamId: t.id, incidentId: i1.id },
      })
    ).rejects.toMatchObject({ code: 'P2002' });
    await db.user.delete({ where: { id: u.id } });
    expect(
      (await db.teamIncidentNotice.findUniqueOrThrow({ where: { id: n1.id } }))
        .acknowledgedById
    ).toBeNull();
    await db.teamIncidentNotice.create({
      data: { teamId: t.id, incidentId: i2.id },
    });
    await db.vendorIncident.delete({ where: { id: i2.id } }); // incident -> notice
    expect(await db.teamIncidentNotice.count({ where: { teamId: t.id } })).toBe(
      1
    );
    await db.team.delete({ where: { id: t.id } }); // team -> notice
    expect(await db.teamIncidentNotice.count({ where: { teamId: t.id } })).toBe(
      0
    );
  });

  it('refuses to delete a vendor that has incidents (Restrict keeps the history)', async () => {
    const v = await vendor();
    await incident('c1', { vendorId: v.id });
    await expect(
      db.saasVendor.delete({ where: { id: v.id } })
    ).rejects.toMatchObject({ code: 'P2003' });
    expect(await db.vendorIncident.count({ where: { vendorId: v.id } })).toBe(
      1
    );
  });
});
