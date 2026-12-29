/**
 * Creating a user from the operator's side (scripts/user-create.ts). A production deployment has no seed (it refuses to
 * run there), no registration screen and no way to invite the first person (an invitation needs an existing account), so
 * the first SUPER_ADMIN of an environment is made here, then given the rest with `pnpm user:role`. Only someone who can
 * reach the database runs it.
 *
 * The password is checked with the policy of the password change (`PasswordService.validatePassword`) and hashed with
 * bcrypt at the cost of the app (`password-cost.ts`); no rule of its own. The hash is
 * made before the transaction, so a slow bcrypt does not hold a lock.
 *
 * The e-mail address is stored as it was given (trimmed, case kept): the login looks the row up with `findUnique({ email })`
 * and an invitation matches `team_invitations.email` (a foreign key to `users.email`) exactly, so a changed case would be
 * an address nobody can type. An address that differs from an existing row (deleted ones included) only in case is refused,
 * as `user-role` treats those rows as one person. The check and the insert are one
 * SERIALIZABLE transaction: of two runs at once PostgreSQL refuses one, which then runs again and finds the account.
 *
 * It lives in scripts/, not in app/: nothing the server runs may create the first SUPER_ADMIN (as for role-admin.ts).
 *
 * `emailVerified` is true. Nothing in the app sends or checks a verification mail (there is no such route), and the flag
 * gates what the operator needs: accepting a team invitation (`invitation-response.ts`) and the e-mail channel of the
 * notifications (`notifications/service.ts`) are refused for an unverified address, forever. Login itself does not look at
 * it. The operator who types the address vouches for it.
 *
 * The audit row (`audit_logs`, same transaction) records who ran it (the OS user and host; `userId` is empty, the new user
 * is `resourceId`), the role and the database role. Neither the address nor the password is written anywhere. Dry-run is the
 * default and writes nothing.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { UserRole, type PrismaClient } from '@/lib/generated/prisma/client';
import { PasswordService } from '@/app/lib/auth/password';
import { PASSWORD_HASH_COST } from '@/app/lib/auth/password-cost';
import { MAX_PASSWORD_LENGTH } from '@/app/lib/auth/password-hasher';
import {
  recordOperatorAction,
  USER_ROLES,
  type Operator,
} from '@/app/lib/auth/role-admin';
import { errorCode } from '@/app/lib/monitoring/error-code';

export const USER_CREATE_AUDIT = 'user.create';

/** The arguments of the command, after the parsing of the command line (the password is not one of them). */
export const createUserSchema = z.object({
  email: z.string().trim().max(254).pipe(z.email()),
  name: z.string().trim().min(1).max(100).optional(),
  role: z.enum(USER_ROLES as [UserRole, ...UserRole[]]).default('USER'),
});

export type CreateUserResult =
  | { ok: true; userId: string | null; role: UserRole; applied: boolean }
  | {
      ok: false;
      reason:
        'invalid-input' | 'weak-password' | 'password-required' | 'exists';
      /** Policy messages for `weak-password` (they name rules, never the password). */
      errors?: string[];
    };

/**
 * Another transaction won (SQLSTATE 40001). Prisma reports it in three forms: P2034; P2010 with the SQLSTATE in its text
 * when a raw query met it; and, when it came at COMMIT, the adapter's own error with no `code` but a `cause`.
 */
function isConflict(error: unknown): boolean {
  const code = errorCode(error);
  if (code === 'P2034') return true;
  if (code === 'P2010') return /\b40001\b/.test(String(error));
  const cause = (error as { cause?: { originalCode?: unknown } } | null)?.cause;
  return cause?.originalCode === '40001';
}

const MAX_ATTEMPTS = 8;
/** Before attempt n + 1 a random wait of up to n times this: runs that retry at once keep meeting on a busy machine. */
const RETRY_STEP_MS = 25;

/**
 * The policy of the password change, and the app's bcrypt cost. bcrypt is called here and not through
 * `PasswordService.hashPassword`: that one runs in production only where the server registered its thread pool, which
 * keeps the event loop free; this process has nothing else to do, and production is where it is for.
 */
async function checkAndHash(
  password: string
): Promise<{ hash: string } | { errors: string[] }> {
  if (password.length > MAX_PASSWORD_LENGTH)
    return { errors: ['Password is too long'] };
  const { valid, errors } = PasswordService.validatePassword(password);
  return valid
    ? { hash: await bcrypt.hash(password, PASSWORD_HASH_COST) }
    : { errors };
}

export async function createUser(
  db: PrismaClient,
  input: {
    args: { email: string; name?: string; role?: string };
    /** Required with `apply`; never read in a dry-run. */
    password?: string;
    apply: boolean;
    operator: Operator;
  }
): Promise<CreateUserResult> {
  const parsed = createUserSchema.safeParse(input.args);
  if (!parsed.success) return { ok: false, reason: 'invalid-input' };
  const { email, name, role } = parsed.data;

  let passwordHash = '';
  if (input.apply) {
    if (!input.password) return { ok: false, reason: 'password-required' };
    const checked = await checkAndHash(input.password);
    if ('errors' in checked)
      return { ok: false, reason: 'weak-password', errors: checked.errors };
    passwordHash = checked.hash;
  }

  const key = email.toLowerCase();
  const attempt = () =>
    db.$transaction(
      async tx => {
        const taken = await tx.$queryRaw<
          Array<{ id: string }>
        >`SELECT id FROM users WHERE lower(email) = ${key} LIMIT 1`;
        if (taken.length > 0) return { ok: false, reason: 'exists' } as const;
        if (!input.apply)
          return { ok: true, userId: null, role, applied: false } as const;
        const user = await tx.user.create({
          data: {
            email,
            name: name ?? null,
            role,
            passwordHash,
            emailVerified: true,
          },
          select: { id: true },
        });
        await recordOperatorAction(tx, {
          action: USER_CREATE_AUDIT,
          userId: user.id,
          operator: input.operator,
          details: { role },
        });
        return { ok: true, userId: user.id, role, applied: true } as const;
      },
      { isolationLevel: 'Serializable' }
    );
  for (let n = 1; ; n++) {
    try {
      return await attempt();
    } catch (error) {
      // the same address made by a transaction that is not serializable (another tool): the constraint caught it
      if (errorCode(error) === 'P2002') return { ok: false, reason: 'exists' };
      if (!isConflict(error) || n >= MAX_ATTEMPTS) throw error;
      await sleep(Math.random() * RETRY_STEP_MS * n);
    }
  }
}
