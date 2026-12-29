/**
 * Changing a user's global role from the operator's side (scripts/user-role.ts). There is no screen or API for it: the
 * first SUPER_ADMIN of an environment cannot be made from the app, and a global role changes what every team sees
 * (the vendor catalog, manual incidents, news feeds). Only someone who can reach the database runs it.
 *
 * The user is named by e-mail (matched without case; two rows that differ only in case are refused as ambiguous). A
 * deleted or locked user cannot be raised, but can always be lowered (an attacked SUPER_ADMIN must be removable). The
 * row is locked while it is read and changed, and the change is recorded in `audit_logs` in the same transaction: from
 * / to and who ran it (the operator's OS user and host; `userId` is left empty, the target is `resourceId`). Setting the role the
 * user already has changes nothing and records nothing. Dry-run is the default. The output names the user by id only.
 * Creating users and passwords is out of scope. Sessions are not ended: the role is read from the database on every
 * request, so a promotion or a demotion takes effect at once.
 */
import {
  UserRole,
  type Prisma,
  type PrismaClient,
} from '@/lib/generated/prisma/client';

/** The roles of the Prisma enum (a role added to the schema is accepted without a second list to update). */
export const USER_ROLES: readonly UserRole[] = Object.values(UserRole);
export const ROLE_CHANGE_AUDIT = 'user.role.change';

export type RoleChangeResult =
  | {
      ok: true;
      userId: string;
      from: UserRole;
      to: UserRole;
      changed: boolean;
      applied: boolean;
    }
  | {
      ok: false;
      reason: 'bad-role' | 'not-found' | 'ambiguous' | 'deleted' | 'locked';
    };

/** A role missing here fails to compile, so a new role has to be placed in the order. */
const RANK: Record<UserRole, number> = { USER: 0, ADMIN: 1, SUPER_ADMIN: 2 };

/** Who ran the command, as the operator's machine knows it (no secret). */
export interface Operator {
  user: string;
  host: string;
}

/**
 * The audit row of an operator's command on a user, in the transaction of the change. `userId` of the row is empty (no
 * session did it): the user it is about is `resourceId`, and the operator and the database role are in the details.
 */
export async function recordOperatorAction(
  tx: Prisma.TransactionClient,
  input: {
    action: string;
    userId: string;
    operator: Operator;
    details: Record<string, string>;
  }
): Promise<void> {
  const [dbRole] = await tx.$queryRaw<
    Array<{ current_user: string }>
  >`SELECT current_user`;
  await tx.auditLog.create({
    data: {
      userId: null,
      action: input.action,
      resource: 'user',
      resourceId: input.userId,
      details: {
        ...input.details,
        by: 'operator-cli',
        operatorUser: input.operator.user,
        operatorHost: input.operator.host,
        dbRole: dbRole?.current_user ?? null,
      },
    },
  });
}

export const isUserRole = (value: string): value is UserRole =>
  (USER_ROLES as readonly string[]).includes(value);

export async function changeUserRole(
  db: PrismaClient,
  input: {
    email: string;
    role: string;
    apply: boolean;
    operator: Operator;
    now?: Date;
  }
): Promise<RoleChangeResult> {
  if (!isUserRole(input.role)) return { ok: false, reason: 'bad-role' };
  const to = input.role;
  const email = input.email.trim().toLowerCase();
  const now = input.now ?? new Date();
  return db.$transaction(async tx => {
    const rows = await tx.$queryRaw<
      Array<{
        id: string;
        role: UserRole;
        deletedAt: Date | null;
        lockedUntil: Date | null;
      }>
    >`SELECT id, role, "deletedAt", "lockedUntil" FROM users WHERE lower(email) = ${email} FOR UPDATE`;
    if (rows.length > 1) return { ok: false, reason: 'ambiguous' } as const;
    const row = rows[0];
    if (!row) return { ok: false, reason: 'not-found' } as const;
    // only a raise is refused for these: lowering an attacked or removed account must always work
    const raise = RANK[to] > RANK[row.role];
    if (raise && row.deletedAt)
      return { ok: false, reason: 'deleted' } as const;
    if (raise && row.lockedUntil && row.lockedUntil.getTime() > now.getTime())
      return { ok: false, reason: 'locked' } as const;
    const changed = row.role !== to;
    if (changed && input.apply) {
      await tx.user.update({ where: { id: row.id }, data: { role: to } });
      await recordOperatorAction(tx, {
        action: ROLE_CHANGE_AUDIT,
        userId: row.id,
        operator: input.operator,
        details: { from: row.role, to },
      });
    }
    return {
      ok: true,
      userId: row.id,
      from: row.role,
      to,
      changed,
      applied: changed && input.apply,
    } as const;
  });
}
