// @vitest-environment node
/**
 * The history of a project's dependency responses (ADR-0023 section 5) against a real PostgreSQL: who may read it, how
 * the resolved rows are folded, what is left to the inbox, how the acknowledging person is shown, and the paging.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:<port>/<db> DATABASE_URL=<same> pnpm exec vitest run --no-file-parallelism tests/integration/supply-chain/finding-history.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { signAccessToken } from '@/app/api/_lib/auth';
import { callerFor, type Handler } from '../../helpers/route-call';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
type Role = 'OWNER' | 'ADMIN' | 'MEMBER' | 'VIEWER';

const T = (n: number) => new Date(Date.UTC(2026, 10, 1, 0, 0, n));

describe.skipIf(!url)('finding history against PostgreSQL', () => {
  let db: PrismaClient;
  let route: { GET: Handler };
  let findingsMod: typeof import('@/app/lib/supply-chain/team-findings');
  const stamp = `${Date.now()}`;
  let seq = 0;
  const users: Record<string, { id: string; jwt: string }> = {};
  const teams: string[] = [];
  let teamA: string;
  let teamB: string;

  const call = callerFor(users, { clientIp: '198.51.100.71' });
  const history = (as: string | null, projectId: string, query = '') =>
    call(
      route.GET,
      'GET',
      `/api/supply-chain/projects/${projectId}/history${query}`,
      { as, params: { id: projectId } }
    );

  const project = async (teamId = teamA, deletedAt: Date | null = null) =>
    (
      await db.supplyChainProject.create({
        data: {
          teamId,
          name: `h-${stamp}-${++seq}`,
          slug: `h-${stamp}-${seq}`,
          deletedAt,
        },
      })
    ).id;

  const advisory = async (
    malicious = false,
    withdrawn = false,
    summary?: string,
    prefix = 'GHSA'
  ) => {
    const id = `${prefix}-hist-${stamp}-${++seq}`;
    await db.osvAdvisory.create({
      data: {
        id,
        modified: T(0),
        isMalicious: malicious,
        withdrawn: withdrawn ? T(1) : null,
        aliases: [],
        summary: summary ?? `summary ${id}`,
        raw: {},
      },
    });
    return id;
  };

  interface RowOptions {
    ecosystem?: string;
    name?: string;
    version?: string;
    malicious?: boolean;
    resolvedAt?: Date | null;
    acknowledgedAt?: Date | null;
    acknowledgedById?: string | null;
    firstSeenAt?: Date;
    openedAt?: Date;
    advisoryId?: string;
  }
  const row = async (projectId: string, o: RowOptions = {}) =>
    db.projectFinding.create({
      data: {
        projectId,
        advisoryId: o.advisoryId ?? (await advisory(o.malicious ?? false)),
        ecosystem: o.ecosystem ?? 'npm',
        name: o.name ?? 'left-pad',
        version: o.version ?? '1.0.0',
        isMalicious: o.malicious ?? false,
        resolvedAt: o.resolvedAt === undefined ? T(10) : o.resolvedAt,
        acknowledgedAt: o.acknowledgedAt ?? null,
        acknowledgedById: o.acknowledgedById ?? null,
        firstSeenAt: o.firstSeenAt ?? T(1),
        openedAt: o.openedAt ?? T(2),
      },
    });

  beforeAll(async () => {
    process.env['DATABASE_URL'] = url;
    delete process.env['UNIFIED_RATE_LIMITING'];
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url, max: 10 });
    const team = async (name: string) => {
      const t = await db.team.create({
        data: { name: `${name}-${stamp}`, slug: `${name}-${stamp}` },
      });
      teams.push(t.id);
      return t.id;
    };
    teamA = await team('hia');
    teamB = await team('hib');
    const person = async (
      key: string,
      teamId: string | null,
      role: Role,
      o: { name?: string | null; leftAt?: Date; deletedAt?: Date } = {}
    ) => {
      const user = await db.user.create({
        data: {
          email: `${key}-hi-${stamp}@example.test`,
          passwordHash: 'x',
          name: o.name === undefined ? key : o.name,
          deletedAt: o.deletedAt ?? null,
        },
      });
      if (teamId)
        await db.teamMember.create({
          data: { userId: user.id, teamId, role, leftAt: o.leftAt ?? null },
        });
      users[key] = {
        id: user.id,
        jwt: signAccessToken({ sub: user.id, email: user.email, role: 'USER' }),
      };
    };
    await person('owner', teamA, 'OWNER');
    await person('member', teamA, 'MEMBER');
    await person('viewer', teamA, 'VIEWER');
    await person('left', teamA, 'OWNER', { leftAt: new Date() });
    await person('ownerB', teamB, 'OWNER');
    await person('noteam', null, 'MEMBER');
    // the people who acknowledged
    await person('alice', teamA, 'MEMBER', { name: 'Alice Example' });
    await person('nameless', teamA, 'MEMBER', { name: '  ' });
    await person('gone', null, 'MEMBER', { name: 'Gone Person' });
    await person('erased', teamA, 'MEMBER', {
      name: 'Erased Person',
      deletedAt: new Date(),
    });
    route = await import('@/app/api/supply-chain/projects/[id]/history/route');
    findingsMod = await import('@/app/lib/supply-chain/team-findings');
  });

  afterAll(async () => {
    if (!db) return;
    await db.team.deleteMany({ where: { id: { in: teams } } });
    await db.osvAdvisory.deleteMany({
      where: { id: { startsWith: `GHSA-hist-${stamp}` } },
    });
    await db.user.deleteMany({
      where: { email: { endsWith: `-hi-${stamp}@example.test` } },
    });
    await db.$disconnect();
  });

  describe('authorization', () => {
    it('answers 401 without a session', async () => {
      expect((await history(null, await project())).status).toBe(401);
    });

    it.each(['owner', 'member', 'viewer'])(
      '%s of the team gets 200',
      async who => {
        const p = await project();
        await row(p);
        const r = await history(who, p);
        expect(r.status).toBe(200);
        expect(r.body.items).toHaveLength(1);
      }
    );

    it.each(['ownerB', 'left', 'noteam'])('%s gets 404', async who => {
      const p = await project();
      await row(p);
      expect((await history(who, p)).status).toBe(404);
    });

    it('is 404 for a deleted project, an unknown id and an id that is not a uuid', async () => {
      const gone = await project(teamA, new Date());
      await row(gone);
      expect((await history('owner', gone)).status).toBe(404);
      expect(
        (await history('owner', '00000000-0000-4000-8000-000000000000')).status
      ).toBe(404);
      expect((await history('owner', 'not-a-uuid')).status).toBe(404);
    });

    it('does not show another team its rows through a project id of its own', async () => {
      const a = await project(teamA);
      const b = await project(teamB);
      await row(a, { name: 'only-a' });
      await row(b, { name: 'only-b' });
      const r = await history('ownerB', b);
      expect(r.body.items.map((i: { name: string }) => i.name)).toEqual([
        'only-b',
      ]);
    });
  });

  describe('what is listed', () => {
    it('lists only resolved rows, and nothing of an empty project', async () => {
      const p = await project();
      expect((await history('owner', p)).body).toEqual({
        items: [],
        nextCursor: null,
      });
      await row(p, { resolvedAt: null, name: 'still-open' });
      await row(p, { name: 'closed' });
      const r = await history('owner', p);
      expect(r.body.items.map((i: { name: string }) => i.name)).toEqual([
        'closed',
      ]);
    });

    it('names the person of the last confirmation when the rows were confirmed on different days by different people', async () => {
      const [low, high] = [users['alice']!.id, users['owner']!.id].sort();
      for (const [first, last] of [
        [low, high],
        [high, low],
      ]) {
        const p = await project();
        const at = { malicious: true, resolvedAt: T(10) };
        await row(p, {
          ...at,
          acknowledgedAt: T(20),
          acknowledgedById: first!,
        });
        await row(p, { ...at, acknowledgedAt: T(30), acknowledgedById: last! });
        const { name } = await db.user.findUniqueOrThrow({
          where: { id: last! },
        });
        const [item] = (await history('owner', p)).body.items;
        expect(item.acknowledgedAt).toBe(T(30).toISOString());
        expect(item.acknowledgedBy).toMatchObject({ kind: 'named', name });
      }
    });

    it('keeps the same name and version of two ecosystems apart', async () => {
      const p = await project();
      await row(p);
      await row(p, { ecosystem: 'PyPI' });
      const { items } = (await history('owner', p)).body;
      expect(
        items.map((i: { ecosystem: string }) => i.ecosystem).sort()
      ).toEqual(['PyPI', 'npm']);
    });

    it('says that an advisory was withdrawn, and cuts a long summary at 300 characters', async () => {
      const p = await project();
      await row(p, {
        advisoryId: await advisory(false, true, 'x'.repeat(400)),
      });
      const [item] = (await history('owner', p)).body.items;
      expect(item.advisories).toHaveLength(1);
      expect(item.advisories[0].withdrawn).toBe(true);
      expect(item.advisories[0].summary).toBe('x'.repeat(300));
    });

    it('lists the compromised advisory first also when its id is after the 50 that are listed', async () => {
      const p = await project();
      for (let i = 0; i < 59; i++) await row(p);
      const last = await advisory(true, false, undefined, 'ZZZZ');
      await row(p, {
        advisoryId: last,
        malicious: true,
        acknowledgedAt: T(30),
        acknowledgedById: users['alice']!.id,
      });
      const [item] = (await history('owner', p)).body.items;
      expect(item.advisoryCount).toBe(60);
      expect(item.advisories).toHaveLength(50);
      expect(item.advisories[0]).toMatchObject({ id: last, isMalicious: true });
    });

    it('folds 20 advisories closed at the same time into one item', async () => {
      const p = await project();
      for (let i = 0; i < 20; i++) await row(p);
      const r = await history('owner', p);
      expect(r.body.items).toHaveLength(1);
      expect(r.body.items[0].advisoryCount).toBe(20);
      expect(r.body.items[0].advisories).toHaveLength(20);
    });

    it('makes a separate item for another closing time, version or name', async () => {
      const p = await project();
      await row(p, { resolvedAt: T(10) });
      await row(p, { resolvedAt: T(20) });
      await row(p, { resolvedAt: T(20), version: '2.0.0' });
      await row(p, { resolvedAt: T(20), name: 'other' });
      expect((await history('owner', p)).body.items).toHaveLength(4);
    });

    it('lists the first 50 advisories and the count, malicious first, with the withdrawn state', async () => {
      const p = await project();
      for (let i = 0; i < 59; i++) await row(p);
      await row(p, {
        advisoryId: await advisory(false, true),
        malicious: false,
      });
      const r = await history('owner', p);
      const item = r.body.items[0];
      expect(item.advisoryCount).toBe(60);
      expect(item.advisories).toHaveLength(50);
      expect(item.advisories[0]).toEqual(
        expect.objectContaining({
          id: expect.stringMatching(/^GHSA-hist-/),
          summary: expect.stringMatching(/^summary /),
          withdrawn: expect.any(Boolean),
          isMalicious: false,
        })
      );
    });

    it('takes the earliest firstSeenAt and openedAt of the item, and shows malicious rows first', async () => {
      const p = await project();
      await row(p, { firstSeenAt: T(5), openedAt: T(6) });
      await row(p, { firstSeenAt: T(3), openedAt: T(8) });
      await row(p, {
        malicious: true,
        acknowledgedAt: T(30),
        acknowledgedById: users['alice']!.id,
        firstSeenAt: T(4),
        openedAt: T(4),
      });
      const [item] = (await history('owner', p)).body.items;
      expect(item.firstSeenAt).toBe(T(3).toISOString());
      expect(item.openedAt).toBe(T(4).toISOString());
      expect(item.isMalicious).toBe(true);
      expect(item.advisories[0].isMalicious).toBe(true);
    });

    it('leaves an item with an unacknowledged malicious row to the inbox, even when it is the only such row', async () => {
      const p = await project();
      await row(p, { name: 'bad', malicious: true });
      await row(p, { name: 'bad' }); // the same version and time, vulnerable: held back with it
      await row(p, { name: 'bad', resolvedAt: T(50) }); // another closing time: its own item
      const names = (await history('owner', p)).body.items.map(
        (i: { name: string; resolvedAt: string }) => i.resolvedAt
      );
      expect(names).toEqual([T(50).toISOString()]);
    });

    it('lists an acknowledged malicious item', async () => {
      const p = await project();
      await row(p, {
        malicious: true,
        acknowledgedAt: T(30),
        acknowledgedById: users['alice']!.id,
      });
      const [item] = (await history('owner', p)).body.items;
      expect(item.isMalicious).toBe(true);
      expect(item.acknowledgedAt).toBe(T(30).toISOString());
    });

    it('every resolved row is in the inbox or in the history, and no item is in both', async () => {
      const p = await project();
      await row(p, { name: 'a-open', resolvedAt: null });
      await row(p, { name: 'b-vuln' });
      await row(p, { name: 'c-bad-unacked', malicious: true });
      await row(p, {
        name: 'd-bad-acked',
        malicious: true,
        acknowledgedAt: T(30),
        acknowledgedById: users['alice']!.id,
      });
      const listed = await history('owner', p);
      const inHistory = new Set(
        listed.body.items.map((i: { name: string }) => i.name)
      );
      const inbox = await findingsMod.listTeamFindings(
        db,
        users['owner']!.id,
        teamA,
        { projectId: p }
      );
      if (!inbox || inbox === 'project-not-found') throw new Error('no inbox');
      const inInbox = new Set(inbox.findings.map(f => f.name));
      for (const name of ['b-vuln', 'c-bad-unacked', 'd-bad-acked'])
        expect(inInbox.has(name) || inHistory.has(name)).toBe(true);
      expect(inHistory.has('c-bad-unacked')).toBe(false);
      expect(inInbox.has('c-bad-unacked')).toBe(true);
      expect(inHistory.has('a-open')).toBe(false);
    });
  });

  describe('who confirmed', () => {
    const only = async (o: RowOptions) => {
      const p = await project();
      await row(p, { malicious: true, acknowledgedAt: T(30), ...o });
      return (await history('owner', p)).body.items[0];
    };

    it('shows the name of an active member', async () => {
      const item = await only({ acknowledgedById: users['alice']!.id });
      expect(item.acknowledgedBy).toEqual({
        kind: 'named',
        name: 'Alice Example',
        former: false,
      });
    });

    it('marks a person who left the team, and a person without a name', async () => {
      expect(
        (await only({ acknowledgedById: users['gone']!.id })).acknowledgedBy
      ).toEqual({ kind: 'named', name: 'Gone Person', former: true });
      expect(
        (await only({ acknowledgedById: users['nameless']!.id })).acknowledgedBy
      ).toEqual({ kind: 'unnamed', former: false });
    });

    it('marks a member whose membership ended, and a member of another team only, as former', async () => {
      for (const [who, name] of [
        ['left', 'left'],
        ['ownerB', 'ownerB'],
      ] as const)
        expect(
          (await only({ acknowledgedById: users[who]!.id })).acknowledgedBy
        ).toEqual({ kind: 'named', name, former: true });
    });

    it('does not show a deleted user, or a row that lost its user', async () => {
      expect(
        (await only({ acknowledgedById: users['erased']!.id })).acknowledgedBy
      ).toEqual({ kind: 'deleted' });
      expect((await only({ acknowledgedById: null })).acknowledgedBy).toEqual({
        kind: 'deleted',
      });
    });

    it('has no actor for a vulnerable version that closed by itself', async () => {
      const p = await project();
      await row(p);
      const [item] = (await history('owner', p)).body.items;
      expect(item.acknowledgedAt).toBeNull();
      expect(item.acknowledgedBy).toBeNull();
    });

    it('never carries an email or a user id', async () => {
      const p = await project();
      await row(p, {
        malicious: true,
        acknowledgedAt: T(30),
        acknowledgedById: users['alice']!.id,
      });
      const raw = JSON.stringify((await history('owner', p)).body);
      expect(raw).not.toContain('@example.test');
      expect(raw).not.toContain(users['alice']!.id);
      expect(raw).not.toMatch(/acknowledgedById|"email"|"userId"/);
    });
  });

  describe('paging', () => {
    it('rejects a cursor that is not ours', async () => {
      const p = await project();
      for (const cursor of [
        'x',
        'a+b',
        Buffer.from('{"t":"x","i":"y"}').toString('base64url'),
        Buffer.from(
          JSON.stringify({ t: T(1).toISOString(), i: 'not-a-uuid' })
        ).toString('base64url'),
        Buffer.from(
          JSON.stringify({
            t: T(1).toISOString(),
            i: '6f1c1d2e-3b4a-4c5d-8e9f-0a1b2c3d4e5f',
            x: 1,
          })
        ).toString('base64url'),
        'A'.repeat(300),
      ])
        expect((await history('owner', p, `?cursor=${cursor}`)).status).toBe(
          400
        );
    });

    it('has no next page at exactly 50 items, and one at 51', async () => {
      const p = await project();
      for (let i = 0; i < 50; i++)
        await row(p, { name: `n${i}`, resolvedAt: T(i) });
      const full = (await history('owner', p)).body;
      expect([full.items.length, full.nextCursor]).toEqual([50, null]);
      await row(p, { name: 'one-more', resolvedAt: T(60) });
      const cut = (await history('owner', p)).body;
      expect(cut.items).toHaveLength(50);
      expect(cut.nextCursor).toEqual(expect.any(String));
    });

    it('orders by closing time, newest first, and pages of 50 hold the same items as one read', async () => {
      const p = await project();
      for (let i = 0; i < 120; i++)
        await row(p, {
          name: `n${String(i).padStart(3, '0')}`,
          resolvedAt: T(i),
        });
      const seen: string[] = [];
      let cursor: string | null = null;
      let pages = 0;
      do {
        const r = await history('owner', p, cursor ? `?cursor=${cursor}` : '');
        expect(r.status).toBe(200);
        seen.push(...r.body.items.map((i: { name: string }) => i.name));
        cursor = r.body.nextCursor;
        pages++;
      } while (cursor);
      expect(pages).toBe(3);
      expect(seen).toHaveLength(120);
      expect(seen[0]).toBe('n119');
      expect(seen[119]).toBe('n000');
      expect(new Set(seen).size).toBe(120);
    });

    it('neither repeats nor skips items closed at the same time across pages', async () => {
      const p = await project();
      const ids: string[] = [];
      for (let i = 0; i < 130; i++)
        ids.push((await row(p, { name: `same${i}`, resolvedAt: T(7) })).id);
      // a few more, older and newer, around them
      for (let i = 0; i < 5; i++)
        await row(p, { name: `new${i}`, resolvedAt: T(9) });
      for (let i = 0; i < 5; i++)
        await row(p, { name: `old${i}`, resolvedAt: T(3) });
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const r = await history('owner', p, cursor ? `?cursor=${cursor}` : '');
        seen.push(...r.body.items.map((i: { id: string }) => i.id));
        cursor = r.body.nextCursor;
      } while (cursor);
      expect(seen).toHaveLength(140);
      expect(new Set(seen).size).toBe(140);
      // the items closed at the same time come in the byte order of their smallest id
      const same = seen.slice(5, 135);
      expect([...same].sort((a, b) => (a < b ? -1 : 1))).toEqual(same);
    });

    it('does not end a page inside an item: a group of 120 advisories is one item on one page', async () => {
      const p = await project();
      for (let i = 0; i < 120; i++) await row(p, { name: 'wide' });
      await row(p, { name: 'next', resolvedAt: T(1) });
      const r = await history('owner', p);
      expect(r.body.items).toHaveLength(2);
      expect(r.body.items[0].advisoryCount).toBe(120);
      expect(r.body.nextCursor).toBeNull();
    });
  });
});
