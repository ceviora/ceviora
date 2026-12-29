// @vitest-environment node
/**
 * The order in which adding several vendors takes its locks, against a real PostgreSQL. Another transaction holds the
 * first row, and the test looks at what the request holds while it waits: nothing after that row. No race has to be won.
 *
 *   VENDOR_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:<port>/<db> DATABASE_URL=<same> \
 *     pnpm exec vitest run --no-file-parallelism tests/integration/vendors/add-several-locks.db.test.ts
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import type { Db } from '@/app/lib/supply-chain/management';
import { addTeamVendors } from '@/app/lib/vendors/service';

const url = process.env['VENDOR_IT_DATABASE_URL'];
const TX = { timeout: 15_000, maxWait: 5_000 };

describe.skipIf(!url)('the locks of adding several vendors', () => {
  let db: PrismaClient;
  let userId: string;
  let teamId: string;
  let ids: string[];
  const stamp = `${Date.now()}`;

  beforeAll(async () => {
    const { createPrismaClient } = await import('@/lib/prisma-client');
    db = createPrismaClient({}, { connectionString: url!, max: 5 });
    userId = (
      await db.user.create({
        data: { email: `locks-${stamp}@example.test`, passwordHash: 'x' },
      })
    ).id;
    teamId = (
      await db.team.create({
        data: { name: `locks-${stamp}`, slug: `locks-${stamp}` },
      })
    ).id;
    await db.teamMember.create({ data: { userId, teamId, role: 'OWNER' } });
    ids = (
      await db.saasVendor.createManyAndReturn({
        data: Array.from({ length: 6 }, (_, i) => ({
          slug: `locks-${stamp}-${i}`,
          displayName: `L${i}`,
        })),
        select: { id: true },
      })
    )
      .map(r => r.id)
      .sort();
  });
  afterEach(async () => {
    await db.teamVendor.deleteMany({ where: { teamId } });
  });
  afterAll(async () => {
    if (!db) return;
    await db.auditLog.deleteMany({ where: { userId } });
    await db.team.delete({ where: { id: teamId } });
    await db.saasVendor.deleteMany({ where: { id: { in: ids } } });
    await db.user.delete({ where: { id: userId } });
    await db.$disconnect();
  });

  const audit = () => ({ userId, ipAddress: '127.0.0.1', userAgent: null });
  const add = (vendorIds: string[], onClient?: (tx: Db) => Promise<Db>) =>
    db.$transaction(async tx => {
      // Without an index the plan gives the rows in the order of the table: the order must come from the statement
      await tx.$executeRaw`SET LOCAL enable_indexscan = off`;
      await tx.$executeRaw`SET LOCAL enable_bitmapscan = off`;
      return addTeamVendors(
        onClient ? await onClient(tx) : tx,
        userId,
        teamId,
        vendorIds,
        audit()
      );
    }, TX);
  /** Until the request waits for a lock that `tx` holds (another connection that waits for something else does not count) */
  const waitingFor = async (tx: Db) => {
    const [holder] = await tx.$queryRaw<{ pid: number }[]>`
      SELECT pg_backend_pid() AS pid`;
    for (let i = 0; i < 200; i++) {
      const [row] = await db.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE ${holder!.pid}::int = ANY(pg_blocking_pids(pid))`;
      if (row!.n > 0) return;
      await new Promise(r => setTimeout(r, 25));
    }
    throw new Error('the request never waited');
  };
  const removed = (order: string[]) =>
    db.teamVendor.createMany({
      data: order.map(vendorId => ({
        teamId,
        vendorId,
        deletedAt: new Date(),
      })),
    });

  it('restores in one order: while it waits for the first row it holds none of the others', async () => {
    await removed([...ids].reverse());
    let request!: Promise<number | 'not-found'>;
    await db.$transaction(async tx => {
      await tx.$queryRaw`
        SELECT id FROM team_vendors
        WHERE "teamId" = ${teamId} AND "vendorId" = ${ids[0]} FOR UPDATE`;
      request = add(ids);
      await waitingFor(tx);
      const free = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM team_vendors
        WHERE "teamId" = ${teamId} FOR UPDATE SKIP LOCKED`;
      expect(free).toHaveLength(ids.length);
    }, TX);
    expect(await request).toBe(ids.length);
  });

  it('inserts in one order, whatever the order of the request', async () => {
    let request!: Promise<number | 'not-found'>;
    await db.$transaction(async tx => {
      await tx.teamVendor.create({ data: { teamId, vendorId: ids[0]! } });
      request = add([...ids].reverse());
      await waitingFor(tx);
      await tx.$executeRaw`SET LOCAL lock_timeout = '500ms'`;
      await tx.teamVendor.create({ data: { teamId, vendorId: ids.at(-1)! } });
    }, TX);
    expect(await request).toBe(ids.length - 2);
  });

  it('leaves alone a row that was removed after the locks were taken', async () => {
    const [a, b] = ids as [string, string];
    await db.teamVendor.create({ data: { teamId, vendorId: a } });
    await removed([b]);
    const count = await add([a, b], async tx => {
      const update = tx.teamVendor.updateManyAndReturn.bind(tx.teamVendor);
      const teamVendor = new Proxy(tx.teamVendor, {
        get: (target, key) =>
          key === 'updateManyAndReturn'
            ? async (args: Parameters<typeof update>[0]) => {
                // between the lock and the update, someone removes the other one
                await db.teamVendor.updateMany({
                  where: { teamId, vendorId: a },
                  data: { deletedAt: new Date() },
                });
                return update(args);
              }
            : Reflect.get(target, key),
      });
      return new Proxy(tx, {
        get: (target, key) =>
          key === 'teamVendor' ? teamVendor : Reflect.get(target, key),
      }) as Db;
    });
    expect(count).toBe(1);
    const rows = await db.teamVendor.findMany({ where: { teamId } });
    expect(rows.find(r => r.vendorId === a)!.deletedAt).not.toBeNull();
    expect(rows.find(r => r.vendorId === b)!.deletedAt).toBeNull();
  });
});
