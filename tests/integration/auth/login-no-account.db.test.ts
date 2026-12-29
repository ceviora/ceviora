// @vitest-environment node
/**
 * A login for an email with no account (or a deleted one) makes the failure UPDATE on an id that is no row, so it needs
 * a pooled connection like a wrong password does: against a real PostgreSQL it changes no row, and when the pool has
 * no connection to give it is a timeout error (a 503 in the route), as for a wrong password on a live account.
 *
 *   SUPPLY_CHAIN_IT_DATABASE_URL=postgresql://postgres:pw@127.0.0.1:39791/postgres DATABASE_URL=<same> pnpm exec vitest run --no-file-parallelism tests/integration/auth/login-no-account.db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { isDbTimeoutError } from '@/lib/db-errors';

const url = process.env['SUPPLY_CHAIN_IT_DATABASE_URL'];
const holder = vi.hoisted(() => ({ client: null as unknown }));
vi.mock('@/app/lib/prisma', () => ({
  get prisma() {
    return holder.client;
  },
}));

describe.skipIf(!url)(
  'failure write for a missing account (PostgreSQL)',
  () => {
    let db: PrismaClient;
    let impatient: PrismaClient;
    let userId: string;
    const stamp = `${Date.now()}`;
    const limits = { maxAttempts: 5, lockoutMs: 900_000 };

    beforeAll(async () => {
      const { createPrismaClient } = await import('@/lib/prisma-client');
      db = createPrismaClient({}, { connectionString: url, max: 5 });
      impatient = createPrismaClient(
        {},
        { connectionString: url, max: 1, connectionTimeoutMillis: 200 }
      );
      await impatient.$queryRaw`SELECT 1`;
      const user = await db.user.create({
        data: {
          email: `noacct-${stamp}@example.test`,
          passwordHash: 'x',
          name: 'noacct',
          failedLoginAttempts: 2,
        },
      });
      userId = user.id;
    });

    afterAll(async () => {
      await db?.user.deleteMany({ where: { id: userId } });
      await db?.$disconnect();
      await impatient?.$disconnect();
    });

    it('changes no row and answers like an UPDATE of nothing', async () => {
      holder.client = db;
      const { recordFailedLogin } =
        await import('@/app/api/_lib/auth/session-store');
      const result = await recordFailedLogin(randomUUID(), new Date(), limits);
      expect(result).toStrictEqual({
        failedLoginAttempts: 0,
        lockedUntil: null,
        lockedNow: false,
      });
      const row = await db.user.findUniqueOrThrow({ where: { id: userId } });
      expect(row.failedLoginAttempts).toBe(2);
      expect(row.lockedUntil).toBeNull();
    });

    it('with no connection to be had it fails with a database timeout, as the write of a live account does', async () => {
      const { recordFailedLogin } =
        await import('@/app/api/_lib/auth/session-store');
      let release!: () => void;
      const held = new Promise<void>(r => (release = r));
      let holding!: () => void;
      const holdingP = new Promise<void>(r => (holding = r));
      const holdTx = impatient.$transaction(
        async tx => {
          await tx.$queryRaw`SELECT 1`;
          holding();
          await held;
        },
        { timeout: 30_000 }
      );
      try {
        await holdingP;
        holder.client = impatient;
        const fail = async (id: string) => {
          try {
            await recordFailedLogin(id, new Date(), limits);
          } catch (error) {
            return error;
          }
          throw new Error('expected a failure');
        };
        const missing = await fail(randomUUID());
        const live = await fail(userId);
        expect(isDbTimeoutError(missing)).toBe(true);
        expect(isDbTimeoutError(live)).toBe(true);
      } finally {
        release();
        await holdTx;
      }
    });
  }
);
