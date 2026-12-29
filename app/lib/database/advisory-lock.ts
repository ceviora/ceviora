/**
 * Runs a job while holding a transaction-level advisory lock, for jobs whose work goes through other connections (and
 * through the network): `{ ran: false }` when another run holds the lock.
 *
 * The transaction only holds the lock; the work uses the client as usual, on other connections. A `SELECT 1` every
 * `keepAliveMs` keeps the lock's transaction from tripping idle_in_transaction_session_timeout, and the lock ends with
 * the transaction (also when the process dies). Nothing but the lock is held across a GitHub or other slow call, so no
 * row lock and no data transaction is left idle.
 *
 * A key is one bigint, or a namespace (int) with an id string (hashed by PostgreSQL), the form that gives each row of a
 * table its own lock (`pg_try_advisory_xact_lock(int, int)`).
 */
import type { PrismaClient } from '@/lib/generated/prisma/client';

export const LOCK_TX_TIMEOUT_MS = 15 * 60 * 1000;
export const LOCK_KEEPALIVE_MS = 15 * 1000;

export type AdvisoryKey = number | { namespace: number; id: string };

export interface AdvisoryLockOptions {
  keepAliveMs?: number | undefined;
  /** The longest the lock may be held (the transaction's own timeout). */
  timeoutMs?: number;
}

export async function withAdvisoryLock<T>(
  db: PrismaClient,
  key: AdvisoryKey,
  fn: () => Promise<T>,
  options: AdvisoryLockOptions | number = {}
): Promise<{ ran: true; value: T } | { ran: false }> {
  const { keepAliveMs = LOCK_KEEPALIVE_MS, timeoutMs = LOCK_TX_TIMEOUT_MS } =
    typeof options === 'number' ? { keepAliveMs: options } : options;
  return db.$transaction(
    async tx => {
      const [row] =
        typeof key === 'number'
          ? await tx.$queryRaw<
              Array<{ ok: boolean }>
            >`SELECT pg_try_advisory_xact_lock(${key}::bigint) AS ok`
          : await tx.$queryRaw<
              Array<{ ok: boolean }>
            >`SELECT pg_try_advisory_xact_lock(${key.namespace}::int, hashtext(${key.id})) AS ok`;
      if (!row?.ok) return { ran: false as const };
      let stop = false;
      let wake: () => void = () => undefined;
      // The catch is attached here, not after fn: a keepalive that fails mid-run (the lock's connection dropped) must not
      // become an unhandled rejection, which ends the worker process. A dropped connection also fails the transaction's
      // commit, so the caller still sees the error.
      const keepAlive = (async () => {
        while (!stop) {
          await new Promise<void>(resolve => {
            const timer = setTimeout(resolve, keepAliveMs);
            wake = () => {
              clearTimeout(timer);
              resolve();
            };
          });
          if (!stop) await tx.$queryRaw`SELECT 1`;
        }
      })().catch(() => {
        stop = true;
      });
      try {
        return { ran: true as const, value: await fn() };
      } finally {
        stop = true;
        wake();
        await keepAlive;
      }
    },
    { timeout: timeoutMs, maxWait: 5000 }
  );
}
