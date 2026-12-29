import { randomUUID } from 'node:crypto';
import { prisma } from '@/app/lib/prisma';
import { isDeviceLabel } from '@/app/lib/auth/device-label';

/**
 * The server side of a browser session (ADR-0027), on the existing `Session` table (no schema change).
 *
 *  - `id` is the `sid` claim of the refresh token; `token` holds the `jti` of the CURRENT refresh token (a random
 *    UUID, the one column that is NOT NULL and unique) and is replaced on every refresh (rotation);
 *  - `refreshToken` (the existing nullable, unique column) holds the jti of the PREVIOUS token: only that one, and only
 *    within REFRESH_RACE_WINDOW_MS of the rotation, is the loser of a race; any other stale jti is a replay (ADR-0027);
 *  - `expiresAt` is absolute: it is set at login and never extended by a rotation (the new refresh token's `exp`
 *    never passes it);
 *  - `userAgent` holds only the device label (`describeUserAgent`: "Chrome · macOS", a closed vocabulary, at most 32
 *    characters), written at login and never by a rotation; the raw header and `ipAddress` stay null (PII).
 * The functions take `now` so tests can inject the clock. No Next.js import (usable from the custom server).
 */

/** A rotated-away token presented within this long of the rotation is a lost race, not a replay (ADR-0027). */
export const REFRESH_RACE_WINDOW_MS = 10_000;

const UNIT_MS: Record<string, number> = {
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
};

/**
 * `REFRESH_TOKEN_EXPIRES_IN` in milliseconds: a whole number with an optional unit `s`, `m`, `h`, `d` or `w` ("30d",
 * "12h", "900s"; a bare number is seconds, as in jsonwebtoken), at least one second. Anything else throws a clear
 * error at the first use (the first login), not a surprise later: a session lifetime nobody can state is not guessed.
 */
export function refreshTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env['REFRESH_TOKEN_EXPIRES_IN'] || '30d').trim();
  const m = /^(\d+)\s*([smhdw])?$/.exec(raw);
  const ms = m ? Number(m[1]) * (m[2] ? UNIT_MS[m[2]]! : 1000) : NaN;
  if (!Number.isFinite(ms) || ms < 1000)
    throw new Error(
      'REFRESH_TOKEN_EXPIRES_IN must be a whole duration of at least one second such as "30d", "12h", "90m", "900s" or a number of seconds'
    );
  return ms;
}

export interface SessionHandle {
  id: string;
  /** The jti of the refresh token to issue. */
  jti: string;
  expiresAt: Date;
}

/** A new session for `userId`: the row, and the identifiers of its first refresh token. */
export async function createSession(
  userId: string,
  now: Date = new Date(),
  env: NodeJS.ProcessEnv = process.env,
  // a transaction client, to make the new row part of a larger write (login reads the password hash first)
  db: Pick<typeof prisma, 'session'> = prisma,
  // the label of the device (login only); a refresh never passes one
  deviceLabel: string | null = null
): Promise<SessionHandle> {
  const jti = randomUUID();
  const expiresAt = new Date(now.getTime() + refreshTtlMs(env));
  const row = await db.session.create({
    data: {
      userId,
      token: jti,
      expiresAt,
      lastActivity: now,
      userAgent: isDeviceLabel(deviceLabel) ? deviceLabel : null,
    },
    select: { id: true },
  });
  return { id: row.id, jti, expiresAt };
}

export interface SessionRow {
  id: string;
  userId: string;
  token: string;
  /** The jti of the previous refresh token (set by a rotation), or null. */
  refreshToken: string | null;
  expiresAt: Date;
  isActive: boolean;
  revokedAt: Date | null;
  updatedAt: Date;
}

export async function findSession(id: string): Promise<SessionRow | null> {
  return prisma.session.findUnique({
    where: { id },
    select: {
      id: true,
      userId: true,
      token: true,
      refreshToken: true,
      expiresAt: true,
      isActive: true,
      revokedAt: true,
      updatedAt: true,
    },
  });
}

/**
 * Replace the current jti `fromJti` by `toJti` (and keep `fromJti` as the previous one), once: the compare-and-set is one UPDATE, so of two requests that
 * present the same token exactly one gets `true`. False when the session is gone, revoked, expired or already
 * rotated.
 */
export async function rotateSession(
  id: string,
  fromJti: string,
  toJti: string,
  now: Date = new Date()
): Promise<boolean> {
  const { count } = await prisma.session.updateMany({
    where: {
      id,
      token: fromJti,
      revokedAt: null,
      isActive: true,
      expiresAt: { gt: now },
    },
    data: { token: toJti, refreshToken: fromJti, lastActivity: now },
  });
  return count === 1;
}

/** Revoke one session (`userId` pins it to its owner). Idempotent. */
export async function revokeSession(
  id: string,
  userId?: string,
  now: Date = new Date(),
  // a transaction client, to make the revocation part of a larger write (signOutSession)
  db: Pick<typeof prisma, 'session'> = prisma
): Promise<boolean> {
  const { count } = await db.session.updateMany({
    where: { id, ...(userId ? { userId } : {}), revokedAt: null },
    data: { isActive: false, revokedAt: now },
  });
  return count > 0;
}

/** Revoke every live session of a user (password change, "sign out everywhere"). Returns how many. */
export async function revokeAllSessions(
  userId: string,
  now: Date = new Date(),
  // a transaction client, to make the revocation part of a larger write (a password change)
  db: Pick<typeof prisma, 'session'> = prisma
): Promise<number> {
  const { count } = await db.session.updateMany({
    where: { userId, revokedAt: null },
    data: { isActive: false, revokedAt: now },
  });
  return count;
}

/**
 * Set `User.tokensValidAfter` to `now` only when that is later than the stored value: a node whose clock runs behind
 * must not move the cut-off back and bring an already revoked access token to life.
 */
async function raiseTokensValidAfter(
  db: Pick<typeof prisma, 'user'>,
  userId: string,
  now: Date
): Promise<void> {
  await db.user.updateMany({
    where: {
      id: userId,
      OR: [{ tokensValidAfter: null }, { tokensValidAfter: { lt: now } }],
    },
    data: { tokensValidAfter: now },
  });
}

/**
 * Lock the user row for the rest of the transaction. Every writer takes the locks in the same order, user then
 * session (`PasswordService.storePassword` updates the user first, then revokes the sessions), so two of them on one
 * user wait for each other instead of deadlocking. A refresh takes only the session row.
 */
export async function lockUser(
  db: Pick<typeof prisma, '$queryRaw'>,
  userId: string
): Promise<void> {
  await db.$queryRaw`SELECT 1 FROM "users" WHERE "id" = ${userId} FOR NO KEY UPDATE`;
}

/** The login found the account locked (`lockedUntil`) under the user row lock: no session was created. */
export interface LoginLocked {
  locked: true;
  lockedUntil: Date;
}

/** Narrows the result of createSessionIfHashUnchanged to the locked case. */
export function isLoginLocked(
  outcome: SessionHandle | LoginLocked | null
): outcome is LoginLocked {
  return outcome !== null && (outcome as Partial<LoginLocked>).locked === true;
}

/**
 * Create the session of a login, only if the password hash is still the one that was checked and the account is not
 * locked: in one transaction, read the hash and the lock under the user row lock (the lock a password change and a
 * failed login take, so they are ordered), and when the hash is the same and there is no lock, record the login on the
 * user and create the row. Null when the hash changed meanwhile (the password was changed while it was being checked):
 * the caller treats it like a wrong password. `{ locked: true }` when the account was locked in the meantime (a login
 * that passed the first check, then the fifth wrong password locked the account): nothing is written, and the caller
 * treats it like a wrong password too (the same response as for a wrong password on a locked account).
 * The row lock is exclusive, not shared: the user row is updated in the same transaction, and two logins that each held a
 * shared lock would deadlock on the upgrade.
 */
export async function createSessionIfHashUnchanged(
  userId: string,
  checkedHash: string,
  now: Date,
  deviceLabel: string | null = null
): Promise<SessionHandle | LoginLocked | null> {
  return prisma.$transaction(
    async tx => {
      const rows = await tx.$queryRaw<
        { passwordHash: string; lockedUntil: Date | null }[]
      >`SELECT "passwordHash", "lockedUntil" FROM "users" WHERE "id" = ${userId} FOR NO KEY UPDATE`;
      if (rows[0]?.passwordHash !== checkedHash) return null;
      const lockedUntil = rows[0].lockedUntil;
      if (lockedUntil && lockedUntil > now)
        return { locked: true, lockedUntil };
      await tx.user.update({
        where: { id: userId },
        data: { lastLoginAt: now, failedLoginAttempts: 0, lockedUntil: null },
      });
      return createSession(userId, now, process.env, tx, deviceLabel);
    },
    { maxWait: 10_000, timeout: 15_000 }
  );
}

/**
 * Count one failed login in one statement, so parallel wrong passwords for one account are all counted and the count
 * and the account lock cannot be written apart. At `maxAttempts` the account is locked for `lockoutMs` from `now`; an
 * account lock that is still in force is never extended.
 */
export async function recordFailedLogin(
  userId: string,
  now: Date,
  limits: { maxAttempts: number; lockoutMs: number }
): Promise<{
  failedLoginAttempts: number;
  lockedUntil: Date | null;
  lockedNow: boolean;
}> {
  const lockUntil = new Date(now.getTime() + limits.lockoutMs);
  const [row] = await prisma.$queryRaw<
    { failedLoginAttempts: number; lockedUntil: Date | null }[]
  >`UPDATE "users" SET "failedLoginAttempts" = "failedLoginAttempts" + 1,
      "lockedUntil" = CASE
        WHEN "lockedUntil" > ${now} THEN "lockedUntil"
        WHEN "failedLoginAttempts" + 1 >= ${limits.maxAttempts} THEN ${lockUntil}
        ELSE "lockedUntil" END
    WHERE "id" = ${userId}
    RETURNING "failedLoginAttempts", "lockedUntil"`;
  if (!row)
    return { failedLoginAttempts: 0, lockedUntil: null, lockedNow: false };
  // True when the lock written is the one this statement would write. Two failures in the same millisecond can both
  // read true (the statement does not tell which of them set it).
  const lockedNow =
    row.lockedUntil !== null &&
    row.lockedUntil.getTime() === lockUntil.getTime();
  return { ...row, lockedNow };
}

/**
 * The cut-off of a sign-out or a password change: `now`, or the latest `lastActivity` of the rows just revoked when
 * that is later (with `allRows`, of every row of the where, whenever it was revoked: a password change ends every
 * access token, whichever session issued it). A refresh that committed its rotation just before the sign-out or the
 * change holds the row with `lastActivity` = the `iat` of the access token it issued, which can be after this
 * transaction's `now` (a refresh signs after its user check, and after a wait of up to a second when it fell in the
 * second of a cut-off).
 * Read after the UPDATE, so the row lock has ordered the two: a rotation that comes after finds the row revoked and
 * issues nothing.
 */
export async function cutOffFor(
  db: Pick<typeof prisma, 'session'>,
  where: { id?: string; userId: string },
  now: Date,
  allRows = false
): Promise<Date> {
  const latest = await db.session.findFirst({
    where: allRows ? where : { ...where, revokedAt: now },
    orderBy: { lastActivity: 'desc' },
    select: { lastActivity: true },
  });
  const last = latest?.lastActivity;
  return last && last > now ? last : now;
}

/**
 * Sign out one session and end every access token of the user issued so far (`User.tokensValidAfter`; one
 * transaction, lock order user -> session). The access token carries no `sid`, so the cut-off is per user: the user's
 * other browsers renew their access token with their refresh token (still valid) on the next 401. False (nothing
 * written) when the row is not the user's or already revoked. `now` defaults to the time inside the transaction.
 */
export async function signOutSession(
  id: string,
  userId: string,
  now?: Date
): Promise<boolean> {
  return prisma.$transaction(async tx => {
    await lockUser(tx, userId);
    const at = now ?? new Date();
    if (!(await revokeSession(id, userId, at, tx))) return false;
    await raiseTokensValidAfter(
      tx,
      userId,
      await cutOffFor(tx, { id, userId }, at)
    );
    return true;
  });
}

/** Sign out every session of the user and end every access token issued so far (one transaction). Returns how many sessions. */
export async function signOutAllSessions(
  userId: string,
  now?: Date
): Promise<number> {
  return prisma.$transaction(async tx => {
    await lockUser(tx, userId);
    const at = now ?? new Date();
    const count = await revokeAllSessions(userId, at, tx);
    await raiseTokensValidAfter(
      tx,
      userId,
      await cutOffFor(tx, { userId }, at)
    );
    return count;
  });
}
