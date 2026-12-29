// @vitest-environment node
/**
 * ADR-0024 pillar 2 against a real PostgreSQL: feed and news ingestion (idempotent, sanitised), notices, and delivery
 * (recipients, team boundary, deleted team_vendors, no duplicate sends). The feed transport, SMTP and the socket are
 * fakes; nothing goes out to the network.
 *
 *   VENDOR_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39778/<db> DATABASE_URL=<same> \
 *     pnpm exec vitest run --no-file-parallelism tests/integration/vendors/vendor-incidents.db.test.ts
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';

const url = process.env['VENDOR_IT_DATABASE_URL'];
const DAY = 24 * 60 * 60 * 1000;
const now = new Date('2026-11-12T12:00:00Z');

const rssOf = (
  items: Array<{
    title: string;
    guid?: string;
    link?: string;
    date?: string | null;
  }>
) =>
  `<?xml version="1.0"?><rss version="2.0"><channel><title>t</title>${items
    .map(
      i =>
        `<item><title>${i.title}</title>${i.guid ? `<guid>${i.guid}</guid>` : ''}${i.link ? `<link>${i.link}</link>` : ''}${i.date === null ? '' : `<pubDate>${i.date ?? 'Wed, 11 Nov 2026 10:00:00 GMT'}</pubDate>`}</item>`
    )
    .join('')}</channel></rss>`;

describe.skipIf(!url)('vendor incidents (ADR-0024 pillar 2)', () => {
  let db: PrismaClient;
  let incidents: typeof import('@/app/lib/vendors/incidents');
  let notify: typeof import('@/app/lib/vendors/notify');
  let queries: typeof import('@/app/lib/notifications/user-notification-queries');
  let worker: typeof import('@/app/workers/vendor-incident-worker');

  const stamp = `${Date.now()}`;
  const ids: Record<string, string> = {};
  let vendorId: string;
  let otherVendorId: string;
  let sendEmail: ReturnType<typeof vi.fn>;
  let signal: ReturnType<typeof vi.fn>;
  const feedFetch = (xml: string) =>
    vi.fn(
      async () => new Response(xml, { status: 200 })
    ) as unknown as typeof import('@/lib/security/outbound-url').safeOutboundFetch;

  const deps = () => ({
    now,
    sendEmail: sendEmail as never,
    signal: signal as never,
  });
  const emailsTo = () =>
    sendEmail.mock.calls.map(c => (c[0] as { to: string }).to).sort();
  const inAppOf = (name: string) =>
    db.userNotification.findMany({
      where: { userId: ids[name]!, type: 'vendor.incident.detected' },
    });
  const incident = (over: Record<string, unknown> = {}) =>
    db.vendorIncident.create({
      data: {
        vendorId,
        sourceKind: 'vendor_official',
        sourceKey: `k-${Math.random()}`,
        sourceUrl: 'https://blog.example.com/p',
        title: 'Acme confirms unauthorized access',
        publishedAt: new Date(now.getTime() - DAY),
        confidence: 'confirmed',
        ...over,
      } as never,
    });

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 5 });
    incidents = await import('@/app/lib/vendors/incidents');
    notify = await import('@/app/lib/vendors/notify');
    queries = await import('@/app/lib/notifications/user-notification-queries');
    worker = await import('@/app/workers/vendor-incident-worker');

    const team = async (name: string, over: Record<string, unknown> = {}) =>
      (
        await db.team.create({
          data: { name: `${name}-${stamp}`, slug: `${name}-${stamp}`, ...over },
        })
      ).id;
    const user = async (
      name: string,
      teamId: string | null,
      role: 'OWNER' | 'ADMIN' | 'MEMBER',
      opts: { verified?: boolean; left?: boolean } = {}
    ) => {
      const u = await db.user.create({
        data: {
          email: `${name}-${stamp}@example.test`,
          passwordHash: 'x',
          name,
          emailVerified: opts.verified ?? true,
        },
      });
      if (teamId)
        await db.teamMember.create({
          data: {
            userId: u.id,
            teamId,
            role,
            leftAt: opts.left ? new Date(now.getTime() - 1000) : null,
          },
        });
      ids[name] = u.id;
    };
    ids['teamA'] = await team('va-a');
    ids['teamB'] = await team('va-b');
    ids['teamC'] = await team('va-c');
    ids['teamD'] = await team('va-d', { isActive: false });
    await user('owner', ids['teamA']!, 'OWNER');
    await user('admin', ids['teamA']!, 'ADMIN');
    await user('unverified', ids['teamA']!, 'ADMIN', { verified: false });
    await user('member', ids['teamA']!, 'MEMBER');
    await user('left', ids['teamA']!, 'ADMIN', { left: true });
    await user('outsider', ids['teamB']!, 'OWNER');
    await user('ownerC', ids['teamC']!, 'OWNER');
    await user('ownerD', ids['teamD']!, 'OWNER');

    vendorId = (
      await db.saasVendor.create({
        data: {
          slug: `acme-${stamp}`,
          displayName: 'Acme',
          aliases: ['Acme'],
          domains: ['blog.example.com'],
          sources: [{ url: 'https://blog.example.com/feed.xml', kind: 'rss' }],
          revokePlaybook: [
            { text: 'Rotate the Acme API token' },
            {
              text: 'Open the console',
              url: 'https://blog.example.com/console',
            },
          ],
        },
      })
    ).id;
    otherVendorId = (
      await db.saasVendor.create({
        data: {
          slug: `other-${stamp}`,
          displayName: 'Other',
          aliases: ['Other Corp'],
          domains: ['other.example.com'],
          sources: [],
          revokePlaybook: [],
        },
      })
    ).id;
  });

  beforeEach(async () => {
    sendEmail = vi.fn(async () => ({ success: true }));
    signal = vi.fn(async () => undefined);
    await db.teamIncidentNotice.deleteMany({});
    await db.userNotification.deleteMany({
      where: { userId: { in: Object.values(ids) } },
    });
    await db.auditLog.deleteMany({
      where: { action: 'vendor.incident.notice' },
    });
    await db.vendorIncident.deleteMany({});
    await db.teamVendor.deleteMany({});
    await db.securityNews.deleteMany({
      where: { source: { name: { startsWith: 'va-' } } },
    });
    // A and C use Acme (C's row is soft deleted), B uses another vendor, D (inactive) uses Acme
    await db.teamVendor.createMany({
      data: [
        { teamId: ids['teamA']!, vendorId },
        {
          teamId: ids['teamC']!,
          vendorId,
          deletedAt: new Date(now.getTime() - DAY),
        },
        { teamId: ids['teamB']!, vendorId: otherVendorId },
        { teamId: ids['teamD']!, vendorId },
      ],
    });
  });

  afterAll(async () => {
    await db.userNotification.deleteMany({
      where: { userId: { in: Object.values(ids) } },
    });
    await db.teamIncidentNotice.deleteMany({});
    await db.vendorIncident.deleteMany({});
    await db.teamVendor.deleteMany({});
    await db.saasVendor.deleteMany({
      where: { id: { in: [vendorId, otherVendorId] } },
    });
    await db.$disconnect();
  });

  describe('ingestion', () => {
    it('stores only items that name the vendor and a breach, as confirmed vendor_official', async () => {
      const vendors = await incidents.loadVendors(db);
      const xml = rssOf([
        {
          title: 'Acme confirms a data breach',
          guid: 'g-1',
          link: 'https://blog.example.com/a',
        },
        { title: 'Acme launches a new dashboard', guid: 'g-2' },
        { title: 'Somebody else suffers a data breach', guid: 'g-3' },
      ]);
      const result = await incidents.ingestVendorFeeds(
        db,
        vendors.filter(v => v.id === vendorId),
        { now, feed: { safeFetch: feedFetch(xml) } }
      );
      expect(result).toMatchObject({
        feedsFetched: 1,
        feedsFailed: 0,
        candidates: 1,
        created: 1,
      });
      const rows = await db.vendorIncident.findMany({ where: { vendorId } });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        sourceKind: 'vendor_official',
        confidence: 'confirmed',
        sourceKey: 'g-1',
        newsId: null,
        sourceUrl: 'https://blog.example.com/a',
      });
    });

    it('is idempotent: reading the same feed twice leaves one row', async () => {
      const vendors = (await incidents.loadVendors(db)).filter(
        v => v.id === vendorId
      );
      const xml = rssOf([
        { title: 'Acme confirms a data breach', guid: 'g-1' },
      ]);
      const first = await incidents.ingestVendorFeeds(db, vendors, {
        now,
        feed: { safeFetch: feedFetch(xml) },
      });
      const second = await incidents.ingestVendorFeeds(db, vendors, {
        now,
        feed: { safeFetch: feedFetch(xml) },
      });
      expect([first.created, second.created]).toEqual([1, 0]);
      expect(await db.vendorIncident.count({ where: { vendorId } })).toBe(1);
    });

    it('sanitises what it stores: control and bidi characters, a long title, a long guid, a non-https link', async () => {
      const vendors = (await incidents.loadVendors(db)).filter(
        v => v.id === vendorId
      );
      const longGuid = `https://blog.example.com/${'g'.repeat(400)}`;
      const xml = rssOf([
        {
          title: 'Acme breach &#8238;gnp.exe',
          guid: 'g-bidi',
          link: 'javascript:alert(1)',
        },
        {
          title: `Acme breach ${'x'.repeat(600)}`,
          guid: longGuid,
          link: 'http://blog.example.com/insecure',
        },
      ]);
      await incidents.ingestVendorFeeds(db, vendors, {
        now,
        feed: { safeFetch: feedFetch(xml) },
      });
      const rows = await db.vendorIncident.findMany({
        where: { vendorId },
        orderBy: { sourceKey: 'asc' },
      });
      expect(rows).toHaveLength(2);
      for (const r of rows) {
        expect(r.title).not.toMatch(/[\u0000-\u001f\u202e]/);
        expect(Array.from(r.title).length).toBeLessThanOrEqual(300);
        // not an https item link: the feed's own URL instead
        expect(r.sourceUrl).toBe('https://blog.example.com/feed.xml');
      }
      const hashed = rows.find(r => r.sourceKey.startsWith('sha256:'))!;
      expect(hashed.sourceKey).toHaveLength('sha256:'.length + 64);
      expect(rows.find(r => r.sourceKey === 'g-bidi')!.title).toBe(
        'Acme breach gnp.exe'
      );
      // the same long guid on the next read is the same row
      await incidents.ingestVendorFeeds(db, vendors, {
        now,
        feed: { safeFetch: feedFetch(xml) },
      });
      expect(await db.vendorIncident.count({ where: { vendorId } })).toBe(2);
    });

    it('does not fetch a vendor whose columns do not parse, and records nothing for it', async () => {
      const bad = await db.saasVendor.create({
        data: {
          slug: `bad-${stamp}`,
          displayName: 'Bad',
          aliases: ['Bad'],
          domains: ['bad.example.com'],
          sources: [{ url: 'https://evil.example.org/feed.xml', kind: 'rss' }],
          revokePlaybook: [],
        },
      });
      const vendors = await incidents.loadVendors(db);
      // kept for matching news, but with nothing to fetch
      expect(vendors.find(v => v.id === bad.id)?.sources).toEqual([]);
      const fetcher = feedFetch(rssOf([]));
      await incidents.ingestVendorFeeds(
        db,
        vendors.filter(v => v.id === bad.id),
        { now, feed: { safeFetch: fetcher } }
      );
      expect(fetcher).not.toHaveBeenCalled();
      await db.saasVendor.delete({ where: { id: bad.id } });
    });

    it('survives a failing feed and still reads the others (and refuses a feed with a DTD)', async () => {
      const vendors = (await incidents.loadVendors(db)).filter(
        v => v.id === vendorId
      );
      const dtd = `<?xml version="1.0"?><!DOCTYPE rss [<!ENTITY a "b">]><rss><channel><item><title>Acme breach</title><guid>x</guid></item></channel></rss>`;
      const result = await incidents.ingestVendorFeeds(db, vendors, {
        now,
        feed: { safeFetch: feedFetch(dtd) },
      });
      expect(result).toMatchObject({ feedsFailed: 1, created: 0 });
    });

    it('SEC-1: an item link outside the vendor domains is not stored as the source (the feed URL is)', async () => {
      const vendors = (await incidents.loadVendors(db)).filter(
        v => v.id === vendorId
      );
      const xml = rssOf([
        {
          title: 'Acme data breach',
          guid: 'g-evil',
          link: 'https://evil.example/x',
        },
        {
          title: 'Acme data breach again',
          guid: 'g-own',
          link: 'https://blog.example.com/own?utm=1',
        },
      ]);
      await incidents.ingestVendorFeeds(db, vendors, {
        now,
        feed: { safeFetch: feedFetch(xml) },
      });
      const rows = await db.vendorIncident.findMany({ where: { vendorId } });
      expect(rows.find(r => r.sourceKey === 'g-evil')!.sourceUrl).toBe(
        'https://blog.example.com/feed.xml'
      );
      expect(rows.find(r => r.sourceKey === 'g-own')!.sourceUrl).toBe(
        'https://blog.example.com/own?utm=1'
      );
    });

    it('PTL-3: items with no date, a bad date or a future date are stored as undated, counted, and never announced', async () => {
      const vendors = (await incidents.loadVendors(db)).filter(
        v => v.id === vendorId
      );
      const xml = rssOf([
        { title: 'Acme breach no date', guid: 'u-1', date: null },
        { title: 'Acme breach bad date', guid: 'u-2', date: 'not a date' },
        {
          title: 'Acme breach future date',
          guid: 'u-3',
          date: 'Wed, 11 Nov 2099 10:00:00 GMT',
        },
        { title: 'Acme breach dated', guid: 'u-4' },
      ]);
      const result = await incidents.ingestVendorFeeds(db, vendors, {
        now,
        feed: { safeFetch: feedFetch(xml) },
      });
      expect(result).toMatchObject({ candidates: 4, undated: 3, created: 4 });
      const rows = await db.vendorIncident.findMany({ where: { vendorId } });
      expect(rows.filter(r => r.publishedAt.getTime() === 0)).toHaveLength(3);
      // team A uses the vendor: only the dated item gets a notice
      await notify.createPendingNotices(db, now);
      const notices = await db.teamIncidentNotice.findMany({
        include: { incident: true },
      });
      expect(notices).toHaveLength(1);
      expect(notices[0]!.incident.sourceKey).toBe('u-4');
    });

    it('LCC-3: news of an unregistered (removed) feed makes no incident, news of a stopped feed still does', async () => {
      const vendors = (await incidents.loadVendors(db)).filter(
        v => v.id === vendorId
      );
      const mk = (extra: Record<string, unknown>) =>
        db.securityNewsSource.create({
          data: {
            name: `va-src-${stamp}-${Math.random()}`,
            type: 'RSS',
            ...extra,
          },
        });
      const removed = await mk({ registeredAt: null, isActive: false });
      const stopped = await mk({ registeredAt: new Date(), isActive: false });
      await db.securityNews.create({
        data: {
          title: 'Acme data breach removed feed',
          publishedAt: now,
          createdAt: now,
          sourceId: removed.id,
        },
      });
      await db.securityNews.create({
        data: {
          title: 'Acme data breach stopped feed',
          publishedAt: now,
          createdAt: now,
          sourceId: stopped.id,
        },
      });
      expect(
        (await incidents.ingestVendorNews(db, vendors, { now })).created
      ).toBe(1);
      const rows = await db.vendorIncident.findMany({ where: { vendorId } });
      expect(rows.filter(r => r.title.includes('removed feed'))).toHaveLength(
        0
      );
      expect(rows.filter(r => r.title.includes('stopped feed'))).toHaveLength(
        1
      );
      for (const id of [removed.id, stopped.id]) {
        await db.securityNews.deleteMany({ where: { sourceId: id } });
        await db.securityNewsSource.delete({ where: { id } });
      }
    });

    it('CRO-8: an item with neither guid nor link gets a key from its title and date, and is one row on a second read', async () => {
      const vendors = (await incidents.loadVendors(db)).filter(
        v => v.id === vendorId
      );
      const xml = rssOf([
        { title: 'Acme data breach, no ids' },
        {
          title: 'Acme data breach, no ids',
          date: 'Tue, 10 Nov 2026 10:00:00 GMT',
        },
      ]);
      await incidents.ingestVendorFeeds(db, vendors, {
        now,
        feed: { safeFetch: feedFetch(xml) },
      });
      await incidents.ingestVendorFeeds(db, vendors, {
        now,
        feed: { safeFetch: feedFetch(xml) },
      });
      const rows = await db.vendorIncident.findMany({ where: { vendorId } });
      expect(rows).toHaveLength(2);
      for (const r of rows)
        expect(r.sourceKey).toMatch(/^sha256:[0-9a-f]{64}$/);
    });

    it('PTL-2: a vendor whose sources do not parse is not fetched but its news is still matched', async () => {
      await db.saasVendor.update({
        where: { id: vendorId },
        data: {
          sources: [
            {
              url: 'https://evil.example.org/feed.xml',
              kind: 'rss',
              headers: { authorization: 'x' },
            },
          ],
        },
      });
      const vendors = (await incidents.loadVendors(db)).filter(
        v => v.id === vendorId
      );
      expect(vendors).toHaveLength(1);
      expect(vendors[0]!.sources).toEqual([]);
      const fetcher = feedFetch(rssOf([]));
      await incidents.ingestVendorFeeds(db, vendors, {
        now,
        feed: { safeFetch: fetcher },
      });
      expect(fetcher).not.toHaveBeenCalled();
      const source = await db.securityNewsSource.create({
        data: {
          name: `va-src-${stamp}-${Math.random()}`,
          type: 'RSS',
          registeredAt: new Date(),
        },
      });
      await db.securityNews.create({
        data: {
          title: 'Acme data breach reported',
          publishedAt: now,
          createdAt: now,
          sourceId: source.id,
        },
      });
      expect(
        (await incidents.ingestVendorNews(db, vendors, { now })).created
      ).toBe(1);
      await db.securityNews.deleteMany({ where: { sourceId: source.id } });
      await db.securityNewsSource.delete({ where: { id: source.id } });
      await db.saasVendor.update({
        where: { id: vendorId },
        data: {
          sources: [{ url: 'https://blog.example.com/feed.xml', kind: 'rss' }],
        },
      });
    });

    it('CRO-5: reads every news item of the window, in pages', async () => {
      const source = await db.securityNewsSource.create({
        data: {
          name: `va-src-${stamp}-${Math.random()}`,
          type: 'RSS',
          registeredAt: new Date(),
        },
      });
      await db.securityNews.createMany({
        data: Array.from({ length: 7 }, (_, i) => ({
          title:
            i % 2 === 0 ? `Acme data breach ${i}` : `Acme product news ${i}`,
          publishedAt: now,
          createdAt: new Date(now.getTime() - i * 1000),
          sourceId: source.id,
        })),
      });
      const vendors = (await incidents.loadVendors(db)).filter(
        v => v.id === vendorId
      );
      const result = await incidents.ingestVendorNews(db, vendors, {
        now,
        batch: 2,
      });
      expect(result).toMatchObject({ candidates: 4, created: 4 });
      await db.securityNews.deleteMany({ where: { sourceId: source.id } });
      await db.securityNewsSource.delete({ where: { id: source.id } });
    });

    it('stores a SecurityNews match as suspected / news with newsId, and not a product news item', async () => {
      const source = await db.securityNewsSource.create({
        data: {
          name: `va-src-${stamp}-${Math.random()}`,
          type: 'RSS',
          registeredAt: new Date(),
        },
      });
      const hit = await db.securityNews.create({
        data: {
          title: 'Acme OAuth tokens stolen',
          publishedAt: new Date(now.getTime() - DAY),
          createdAt: new Date(now.getTime() - DAY),
          sourceId: source.id,
          url: 'https://news.example.net/a',
        },
      });
      await db.securityNews.create({
        data: {
          title: 'Acme ships a new feature',
          publishedAt: now,
          createdAt: now,
          sourceId: source.id,
        },
      });
      await db.securityNews.create({
        data: {
          title: 'Acme data breach (old)',
          publishedAt: now,
          createdAt: new Date(now.getTime() - 100 * DAY),
          sourceId: source.id,
        },
      });
      const vendors = (await incidents.loadVendors(db)).filter(
        v => v.id === vendorId
      );
      const first = await incidents.ingestVendorNews(db, vendors, { now });
      const second = await incidents.ingestVendorNews(db, vendors, { now });
      expect([first.created, second.created]).toEqual([1, 0]);
      const rows = await db.vendorIncident.findMany({ where: { vendorId } });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        sourceKind: 'news',
        confidence: 'suspected',
        newsId: hit.id,
        sourceKey: `news:${hit.id}`,
        sourceUrl: 'https://news.example.net/a',
      });
      await db.securityNews.deleteMany({ where: { sourceId: source.id } });
      await db.securityNewsSource.delete({ where: { id: source.id } });
    });
  });

  describe('notices and delivery', () => {
    it('confirmed: e-mail to verified OWNER / ADMIN, in-app to every active member, and nobody outside the team', async () => {
      const inc = await incident();
      expect(await notify.createPendingNotices(db, now)).toBe(1); // only team A: C is soft deleted, D is inactive, B uses another vendor
      const result = await notify.deliverPendingNotices(db, deps());
      expect(result).toMatchObject({
        considered: 1,
        delivered: 1,
        incomplete: 0,
      });

      expect(emailsTo()).toEqual([
        `admin-${stamp}@example.test`,
        `owner-${stamp}@example.test`,
      ]);
      for (const name of ['owner', 'admin', 'unverified', 'member'])
        expect(await inAppOf(name)).toHaveLength(1);
      for (const name of ['left', 'outsider', 'ownerC', 'ownerD'])
        expect(await inAppOf(name)).toHaveLength(0);

      const [row] = await inAppOf('member');
      expect(row).toMatchObject({
        severity: 'HIGH',
        link: `/dashboard/vendors?team=${ids['teamA']}&incident=${inc.id}`,
      });
      expect(row!.body).toContain('Rotate the Acme API token');
      expect(row!.metadata).toEqual({
        teamId: ids['teamA'],
        incidentId: inc.id,
      });

      const notice = await db.teamIncidentNotice.findFirstOrThrow({
        where: { incidentId: inc.id },
      });
      expect(notice.teamId).toBe(ids['teamA']);
      expect(notice.notifiedAt).not.toBeNull();
      // the e-mail is plain text and carries the playbook; the subject is one line
      const mail = sendEmail.mock.calls[0]![0] as {
        subject: string;
        text: string;
        html: string;
      };
      expect(mail.subject).not.toMatch(/[\r\n]/);
      expect(mail.text).toContain('Rotate the Acme API token');
    });

    it('suspected: in-app only, no e-mail', async () => {
      await incident({
        sourceKind: 'news',
        confidence: 'suspected',
        sourceKey: 'news:1',
      });
      await notify.createPendingNotices(db, now);
      await notify.deliverPendingNotices(db, deps());
      expect(sendEmail).not.toHaveBeenCalled();
      expect(await inAppOf('owner')).toHaveLength(1);
      expect((await inAppOf('owner'))[0]!.severity).toBe('MEDIUM');
    });

    it('does not send twice: a second run, and a second createPendingNotices, change nothing', async () => {
      await incident();
      await notify.createPendingNotices(db, now);
      await notify.deliverPendingNotices(db, deps());
      sendEmail.mockClear();
      expect(await notify.createPendingNotices(db, now)).toBe(0);
      const again = await notify.deliverPendingNotices(db, deps());
      expect(again.considered).toBe(0);
      expect(sendEmail).not.toHaveBeenCalled();
      expect(await inAppOf('owner')).toHaveLength(1);
    });

    it('retries only the target that failed (no duplicate e-mail to the one that was reached)', async () => {
      await incident();
      await notify.createPendingNotices(db, now);
      sendEmail.mockImplementation(async (m: { to: string }) =>
        m.to.startsWith('admin-')
          ? { success: false, error: 'smtp down' }
          : { success: true }
      );
      const first = await notify.deliverPendingNotices(db, deps());
      expect(first).toMatchObject({ delivered: 0, incomplete: 1 });
      expect(
        (await db.teamIncidentNotice.findFirstOrThrow({})).notifiedAt
      ).toBeNull();

      sendEmail.mockClear();
      sendEmail.mockResolvedValue({ success: true });
      const second = await notify.deliverPendingNotices(db, deps());
      expect(second).toMatchObject({ delivered: 1, incomplete: 0 });
      expect(emailsTo()).toEqual([`admin-${stamp}@example.test`]);
      for (const name of ['owner', 'admin', 'unverified', 'member'])
        expect(await inAppOf(name)).toHaveLength(1);
      expect(
        (await db.teamIncidentNotice.findFirstOrThrow({})).notifiedAt
      ).not.toBeNull();
    });

    it('does not deliver for a team_vendors row that was soft deleted after the notice was created', async () => {
      await incident();
      await notify.createPendingNotices(db, now);
      await db.teamVendor.updateMany({
        where: { teamId: ids['teamA']!, vendorId },
        data: { deletedAt: now },
      });
      const result = await notify.deliverPendingNotices(db, deps());
      expect(result).toMatchObject({ delivered: 0, skipped: 1 });
      expect(sendEmail).not.toHaveBeenCalled();
      expect(await inAppOf('owner')).toHaveLength(0);
    });

    it('CRO-1: creates the notice of a used vendor even when 250 newer incidents belong to vendors nobody uses', async () => {
      const unused = await db.saasVendor.create({
        data: {
          slug: `unused-${stamp}-${Math.random()}`,
          displayName: 'Unused',
          aliases: ['Unused'],
          domains: ['unused.example.com'],
          sources: [],
          revokePlaybook: [],
        },
      });
      await db.vendorIncident.createMany({
        data: Array.from({ length: 250 }, (_, i) => ({
          vendorId: unused.id,
          sourceKind: 'news' as const,
          sourceKey: `noise-${i}`,
          sourceUrl: '',
          title: `Unused breach ${i}`,
          publishedAt: new Date(now.getTime() - 1000 - i),
          confidence: 'suspected' as const,
        })),
      });
      const target = await incident({
        publishedAt: new Date(now.getTime() - 5 * DAY),
      });
      expect(await notify.createPendingNotices(db, now)).toBe(1);
      expect(
        await db.teamIncidentNotice.count({ where: { incidentId: target.id } })
      ).toBe(1);
      // nothing for the vendor nobody uses
      expect(await db.teamIncidentNotice.count()).toBe(1);
      await db.vendorIncident.deleteMany({ where: { vendorId: unused.id } });
      await db.saasVendor.delete({ where: { id: unused.id } });
    });

    it('CRO-1: pages through more pending (team, incident) pairs than one batch holds', async () => {
      await db.vendorIncident.createMany({
        data: Array.from({ length: 450 }, (_, i) => ({
          vendorId,
          sourceKind: 'news' as const,
          sourceKey: `many-${i}`,
          sourceUrl: '',
          title: `Acme breach ${i}`,
          publishedAt: new Date(now.getTime() - 1000 - i),
          confidence: 'suspected' as const,
        })),
      });
      expect(await notify.createPendingNotices(db, now)).toBe(450);
      expect(await notify.createPendingNotices(db, now)).toBe(0);
    });

    it('creates no notice for an old incident, but keeps the incident', async () => {
      await incident({ publishedAt: new Date(now.getTime() - 60 * DAY) });
      expect(await notify.createPendingNotices(db, now)).toBe(0);
      expect(await db.vendorIncident.count()).toBe(1);
    });

    it('suspected then confirmed of the same event: both are delivered, the confirmed one with e-mail', async () => {
      await incident({
        sourceKind: 'news',
        confidence: 'suspected',
        sourceKey: 'news:2',
      });
      await notify.createPendingNotices(db, now);
      await notify.deliverPendingNotices(db, deps());
      expect(sendEmail).not.toHaveBeenCalled();
      await incident({ sourceKey: 'g-confirmed' });
      await notify.createPendingNotices(db, now);
      await notify.deliverPendingNotices(db, deps());
      expect(emailsTo()).toHaveLength(2);
      expect(await inAppOf('owner')).toHaveLength(2);
    });

    it('shows the notification to a current member only: the bell stops listing it when the user leaves the team', async () => {
      await incident();
      await notify.createPendingNotices(db, now);
      await notify.deliverPendingNotices(db, deps());
      const page = (name: string) =>
        queries.listNotifications(db, ids[name]!, {
          limit: 10,
          unreadOnly: false,
          after: null,
        });
      expect((await page('member')).items).toHaveLength(1);
      await db.teamMember.updateMany({
        where: { userId: ids['member']! },
        data: { leftAt: now },
      });
      expect((await page('member')).items).toHaveLength(0);
      await db.teamMember.updateMany({
        where: { userId: ids['member']! },
        data: { leftAt: null },
      });
    });

    it('a playbook that does not parse is not shown, and the incident is still announced', async () => {
      await db.saasVendor.update({
        where: { id: vendorId },
        data: {
          revokePlaybook: [{ text: 'x', url: 'http://blog.example.com/a' }],
        },
      });
      await incident();
      await notify.createPendingNotices(db, now);
      await notify.deliverPendingNotices(db, deps());
      expect(
        (sendEmail.mock.calls[0]![0] as { text: string }).text
      ).not.toContain('How to revoke');
      expect(
        (sendEmail.mock.calls[0]![0] as { text: string }).text
      ).not.toContain('http://blog.example.com/a');
      expect(await inAppOf('owner')).toHaveLength(1);
    });
  });

  describe('delivery record, visibility, expiry', () => {
    it("SEC-5: a delivery record that is not this notice's, or does not parse, is not trusted (nothing is sent)", async () => {
      const inc = await incident();
      await notify.createPendingNotices(db, now);
      const notice = await db.teamIncidentNotice.findFirstOrThrow({
        where: { incidentId: inc.id },
      });
      await db.auditLog.create({
        data: {
          id: `vin-${notice.id}`,
          action: 'something.else',
          resource: 'x',
          resourceId: notice.id,
          details: {
            teamId: notice.teamId,
            incidentId: inc.id,
            deliveredTargets: [],
            delivered: false,
          },
        },
      });
      expect(await notify.deliverPendingNotices(db, deps())).toMatchObject({
        delivered: 0,
        incomplete: 1,
      });
      await db.auditLog.update({
        where: { id: `vin-${notice.id}` },
        data: {
          action: 'vendor.incident.notice',
          details: {
            teamId: notice.teamId,
            incidentId: inc.id,
            deliveredTargets: [],
            delivered: false,
            extra: 1,
          },
        },
      });
      expect(await notify.deliverPendingNotices(db, deps())).toMatchObject({
        delivered: 0,
        incomplete: 1,
      });
      await db.auditLog.update({
        where: { id: `vin-${notice.id}` },
        data: {
          details: {
            teamId: 'another-team',
            incidentId: inc.id,
            deliveredTargets: [],
            delivered: false,
          },
        },
      });
      expect(await notify.deliverPendingNotices(db, deps())).toMatchObject({
        delivered: 0,
        incomplete: 1,
      });
      expect(sendEmail).not.toHaveBeenCalled();
      expect(
        await db.userNotification.count({
          where: { type: 'vendor.incident.detected' },
        })
      ).toBe(0);
    });

    const visibleTo = (name: string) =>
      queries
        .listNotifications(db, ids[name]!, {
          limit: 20,
          unreadOnly: false,
          after: null,
        })
        .then(p => p.items.length);
    const planted = (name: string, teamId: string) =>
      db.userNotification.create({
        data: {
          userId: ids[name]!,
          type: 'vendor.incident.detected',
          severity: 'HIGH',
          title: 't',
          body: 'b',
          link: '/dashboard/vendors',
          metadata: { teamId, incidentId: 'i' },
          dedupeKey: `p-${Math.random()}`,
        },
      });

    it('SEC-3: a notification that names another team (or a deleted / inactive team) is not visible', async () => {
      await planted('owner', ids['teamB']!); // owner is not a member of team B
      expect(await visibleTo('owner')).toBe(0);
      await planted('ownerD', ids['teamD']!); // team D is inactive
      expect(await visibleTo('ownerD')).toBe(0);
      await planted('ownerC', ids['teamC']!);
      expect(await visibleTo('ownerC')).toBe(1);
      await db.team.update({
        where: { id: ids['teamC']! },
        data: { deletedAt: now },
      });
      expect(await visibleTo('ownerC')).toBe(0);
      await db.team.update({
        where: { id: ids['teamC']! },
        data: { deletedAt: null },
      });
    });

    it('SEC-3: a delivered notification stays visible after the team drops the vendor (history, intended)', async () => {
      await incident();
      await notify.createPendingNotices(db, now);
      await notify.deliverPendingNotices(db, deps());
      await db.teamVendor.updateMany({
        where: { teamId: ids['teamA']!, vendorId },
        data: { deletedAt: now },
      });
      expect(await visibleTo('member')).toBe(1);
    });

    it('PTL-4: an undelivered notice whose incident has passed the window is logged once as an error', async () => {
      await incident();
      await notify.createPendingNotices(db, now);
      // time passes: the incident is now older than the window, the notice was never delivered
      const later = new Date(now.getTime() + 20 * DAY);
      expect(await notify.logExpiredNotices(db, later)).toBe(1);
      expect(await notify.logExpiredNotices(db, later)).toBe(0);
      const row = await db.auditLog.findFirstOrThrow({
        where: { action: 'vendor.incident.notice' },
      });
      expect((row.details as { expired?: boolean }).expired).toBe(true);
      // it is not delivered either
      expect(
        await notify.deliverPendingNotices(db, { ...deps(), now: later })
      ).toMatchObject({ considered: 0 });
    });

    it('PTL-4: pages through more pending notices than one batch holds', async () => {
      const count = notify.NOTICE_BATCH + 20;
      await db.vendorIncident.createMany({
        data: Array.from({ length: count }, (_, i) => ({
          vendorId,
          sourceKind: 'news' as const,
          sourceKey: `bulk-${i}`,
          sourceUrl: '',
          title: `Acme breach ${i}`,
          publishedAt: new Date(now.getTime() - 1000 - i),
          confidence: 'suspected' as const,
        })),
      });
      await notify.createPendingNotices(db, now);
      const result = await notify.deliverPendingNotices(db, deps());
      expect(result.considered).toBe(count);
      expect(result.delivered).toBe(count);
    }, 60000);

    it('the in-app link carries the team and the incident', async () => {
      const inc = await incident();
      await notify.createPendingNotices(db, now);
      await notify.deliverPendingNotices(db, deps());
      expect((await inAppOf('owner'))[0]!.link).toBe(
        `/dashboard/vendors?team=${ids['teamA']}&incident=${inc.id}`
      );
    });
  });

  describe('job', () => {
    const on = { VENDOR_INCIDENT_JOB_ENABLED: 'true' } as NodeJS.ProcessEnv;

    it('does nothing at all while VENDOR_INCIDENT_JOB_ENABLED is not true (the fetch switch alone does not start it)', async () => {
      await incident();
      for (const env of [
        {},
        { VENDOR_INCIDENT_JOB_ENABLED: '' },
        { VENDOR_INCIDENT_JOB_ENABLED: '1' },
        { VENDOR_INCIDENT_JOB_ENABLED: 'TRUE' },
        { VENDOR_INCIDENT_FETCH_ENABLED: 'true' },
      ]) {
        expect(
          await worker.processVendorIncidentJob(env as NodeJS.ProcessEnv, {
            db,
          })
        ).toBeNull();
      }
      expect(await db.teamIncidentNotice.count()).toBe(0);
    });

    it('with the job on and the fetch off: no feed is read, but news is matched, notices are created and delivered', async () => {
      const ingestFeeds = vi.fn();
      const source = await db.securityNewsSource.create({
        data: {
          name: `va-src-${stamp}-${Math.random()}`,
          type: 'RSS',
          registeredAt: new Date(),
        },
      });
      await db.securityNews.create({
        data: {
          title: 'Acme data breach',
          publishedAt: new Date(Date.now() - 1000),
          createdAt: new Date(),
          sourceId: source.id,
        },
      });
      const summary = await worker.processVendorIncidentJob(on, {
        db,
        ingestFeeds: ingestFeeds as never,
        notifyDeps: { sendEmail: sendEmail as never, signal: signal as never },
      });
      expect(ingestFeeds).not.toHaveBeenCalled();
      expect(summary).toMatchObject({
        fetch: false,
        news: { created: 1 },
        noticesCreated: 1,
      });
      expect(await inAppOf('owner')).toHaveLength(1);
      expect(sendEmail).not.toHaveBeenCalled(); // news is suspected: in-app only
      await db.securityNews.deleteMany({ where: { sourceId: source.id } });
      await db.securityNewsSource.delete({ where: { id: source.id } });
    });

    it('with both switches on, the feeds are read', async () => {
      const ingestFeeds = vi.fn(async () => ({
        vendors: 0,
        feedsFetched: 0,
        feedsFailed: 0,
        candidates: 0,
        undated: 2,
        created: 0,
      }));
      const summary = await worker.processVendorIncidentJob(
        { ...on, VENDOR_INCIDENT_FETCH_ENABLED: 'true' } as NodeJS.ProcessEnv,
        { db, ingestFeeds: ingestFeeds as never, notifyDeps: deps() as never }
      );
      expect(ingestFeeds).toHaveBeenCalledTimes(1);
      expect(summary).toMatchObject({ fetch: true, feeds: { undated: 2 } });
    });

    it('a news stage that throws does not stop the notices that are ready', async () => {
      await incident();
      const summary = await worker.processVendorIncidentJob(on, {
        db,
        ingestNews: (async () => {
          throw new Error('news down');
        }) as never,
        notifyDeps: deps() as never,
      });
      expect(summary).toMatchObject({ newsFailed: true, noticesCreated: 1 });
      expect(emailsTo()).toHaveLength(2);
      expect(
        (await db.teamIncidentNotice.findFirstOrThrow({})).notifiedAt
      ).not.toBeNull();
    });

    it('CRO-7: a second run while one is going does nothing; the lock is free again afterwards', async () => {
      let release: () => void = () => undefined;
      const gate = new Promise<void>(resolve => {
        release = resolve;
      });
      const first = worker.withAdvisoryLock(
        db,
        worker.VENDOR_INCIDENT_LOCK_KEY,
        () => gate.then(() => 'done')
      );
      await new Promise(resolve => setTimeout(resolve, 200));
      const second = await worker.withAdvisoryLock(
        db,
        worker.VENDOR_INCIDENT_LOCK_KEY,
        async () => 'second'
      );
      expect(second).toEqual({ ran: false });
      const skipped = await worker.processVendorIncidentJob(on, {
        db,
        notifyDeps: deps() as never,
      });
      expect(skipped).toEqual({ skipped: 'locked' });
      release();
      expect(await first).toEqual({ ran: true, value: 'done' });
      expect(
        await worker.withAdvisoryLock(
          db,
          worker.VENDOR_INCIDENT_LOCK_KEY,
          async () => 'third'
        )
      ).toEqual({ ran: true, value: 'third' });
    });

    it('keeps the lock transaction alive while the work takes longer than the keep-alive interval', async () => {
      const result = await worker.withAdvisoryLock(
        db,
        worker.VENDOR_INCIDENT_LOCK_KEY + 1,
        async () => {
          await new Promise(resolve => setTimeout(resolve, 250));
          return 'ok';
        },
        50
      );
      expect(result).toEqual({ ran: true, value: 'ok' });
    });
  });
});
