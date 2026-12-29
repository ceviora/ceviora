/**
 * Give an existing user a global role (USER / ADMIN / SUPER_ADMIN). A SUPER_ADMIN manages the
 * vendor catalog, manual incidents and the news feeds. An environment with no user yet needs `pnpm user:create` first. Dry-run is the default.
 *
 *   pnpm user:role <email> <USER|ADMIN|SUPER_ADMIN>            # show what would change
 *   pnpm user:role <email> <USER|ADMIN|SUPER_ADMIN> --apply    # change it (recorded in audit_logs)
 *
 * Run from a checkout with DATABASE_URL pointing at the environment's database (the production image does not ship
 * scripts/). --apply takes DATABASE_URL from the environment only, not from a .env file, and refuses one whose target
 * cannot be told for certain. Exit code: 0 on success (or nothing to change), 1 on a usage error, a refused DATABASE_URL,
 * an unknown / deleted / locked user, or a database error. The output names the user by id only.
 */
// before load-env: a .env file must not decide where an --apply goes
import {
  currentOperator,
  describeTarget,
  explicitDatabaseUrl,
  failureOf,
  operatorUser,
  targetRefusal,
} from './lib/operator';
import '../lib/load-env';
import { createPrismaClient } from '../lib/prisma-client';
import {
  USER_ROLES,
  changeUserRole,
  type RoleChangeResult,
} from '../app/lib/auth/role-admin';

export { describeTarget, operatorUser };

const outcome = (r: Extract<RoleChangeResult, { ok: true }>): string =>
  r.changed
    ? `user ${r.userId}: ${r.from} -> ${r.to} ${r.applied ? '(applied)' : '(dry-run; add --apply to change it)'}`
    : `user ${r.userId} already has ${r.to}; nothing to change`;

export async function main(
  argv: string[],
  explicitUrl: string | undefined = explicitDatabaseUrl
): Promise<number> {
  const args = argv.filter(a => a !== '--apply');
  const apply = argv.includes('--apply');
  const [email, role] = args;
  if (!email || !role || args.length !== 2) {
    console.error(
      `usage: user:role <email> <${USER_ROLES.join('|')}> [--apply]`
    );
    return 1;
  }
  // which database this acts on (host and name only, no credentials)
  console.log(`database: ${describeTarget(process.env['DATABASE_URL'])}`);
  const refusal = apply ? targetRefusal(explicitUrl) : null;
  if (refusal) {
    console.error(`user:role: ${refusal}; nothing changed`);
    return 1;
  }
  const db = createPrismaClient();
  try {
    const result = await changeUserRole(db, {
      email,
      role,
      apply,
      operator: currentOperator(),
    });
    // `=== false`: without strictNullChecks a truthiness test does not narrow the union
    if (result.ok === false) {
      const why = {
        'bad-role': `role must be one of ${USER_ROLES.join(', ')}`,
        'not-found': 'no user with that e-mail',
        ambiguous:
          'more than one user has that e-mail in a different case; fix the rows first',
        deleted: 'the user is deleted (a deleted user can only be lowered)',
        locked: 'the user is locked (a locked user can only be lowered)',
      }[result.reason];
      console.error(`user:role: ${why}; nothing changed`);
      return 1;
    }
    console.log(outcome(result));
    return 0;
  } catch (error) {
    console.error(`user:role failed: ${failureOf(error)}`);
    return 1;
  } finally {
    // a failing disconnect must not replace the result (and its error can quote the connection)
    await db.$disconnect().catch(() => undefined);
  }
}

/* v8 ignore next 2 -- the entry point when run with tsx; main() is what the tests call */
if (process.argv[1]?.endsWith('user-role.ts'))
  void main(process.argv.slice(2)).then(code => process.exit(code));
