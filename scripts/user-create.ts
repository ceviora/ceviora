/**
 * Create a user from the operator's side: the first SUPER_ADMIN of an environment, who can then create the team on the
 * screen, invite the others and manage the vendor catalog. Dry-run is the default.
 *
 *   pnpm user:create <email> [--name <display name>] [--role USER|ADMIN|SUPER_ADMIN]            # check it
 *   pnpm user:create <email> [--name <display name>] [--role USER|ADMIN|SUPER_ADMIN] --apply    # create it
 *
 * The password is asked for only with --apply, never taken from an argument or an environment variable: twice without
 * echo at a terminal, or the first line of standard input when it is not one (`pass show ceviora/admin | pnpm user:create
 * <email> --apply`). It has to satisfy the policy of the password change. The user is created with a verified address.
 *
 * Run from a checkout with DATABASE_URL pointing at the environment's database (the production image does not ship
 * scripts/). Exit code: 0 on success, 1 on a usage error, a refused password, an address that is already an account
 * (deleted ones too, in any letter case), a database that is not named for certain, or a database error. --apply takes
 * DATABASE_URL from the environment only, not from a .env file. Neither the address nor the password is printed or
 * recorded; the user is named by id. (The address is an argument, so the shell history, `ps` and the line that pnpm prints
 * without `-s` have it.)
 */
import type { Writable } from 'node:stream';
// before load-env: a .env file must not decide where an --apply goes
import {
  currentOperator,
  describeTarget,
  explicitDatabaseUrl,
  failureOf,
  targetRefusal,
} from './lib/operator';
import '../lib/load-env';
import { createPrismaClient } from '../lib/prisma-client';
import { USER_ROLES } from '../app/lib/auth/role-admin';
import { createUser, createUserSchema } from './lib/create-user';
import { readNewPassword, type PasswordInput } from './lib/read-password';

const USAGE = `usage: user:create <email> [--name <display name>] [--role ${USER_ROLES.join('|')}] [--apply]`;

const INVALID = `the address is not a valid e-mail address, the name is empty or too long, or the role is not one of ${USER_ROLES.join(', ')}`;

export interface ParsedArgs {
  email: string;
  name?: string;
  role?: string;
  apply: boolean;
}

/** The options that take a value, by flag. */
const VALUE_OF = { '--name': 'name', '--role': 'role' } as const;
const isValueFlag = (arg: string): arg is keyof typeof VALUE_OF =>
  Object.hasOwn(VALUE_OF, arg);

/** The command line, or null when it is not understood (nothing of it is echoed: it holds an address). */
export function parseArgs(argv: string[]): ParsedArgs | null {
  const parsed: Partial<ParsedArgs> = {};
  const rest = [...argv];
  while (rest.length > 0) {
    const arg = rest.shift()!;
    if (arg === '--apply') {
      parsed.apply = true;
      continue;
    }
    const key = isValueFlag(arg) ? VALUE_OF[arg] : 'email';
    const value = isValueFlag(arg) ? rest.shift() : arg;
    // a value that is missing or looks like an option, an unknown option, or the same thing twice
    if (value === undefined || value.startsWith('--') || key in parsed)
      return null;
    parsed[key] = value;
  }
  const { email, apply = false } = parsed;
  return email === undefined ? null : { ...parsed, email, apply };
}

export interface Deps {
  createDb: typeof createPrismaClient;
  stdin: PasswordInput;
  stderr: Writable;
  env: NodeJS.ProcessEnv;
  /** DATABASE_URL as the process started with it, before any .env file */
  explicitUrl: string | undefined;
}

const defaultDeps = (): Deps => ({
  createDb: createPrismaClient,
  stdin: process.stdin,
  stderr: process.stderr,
  env: process.env,
  explicitUrl: explicitDatabaseUrl,
});

/** Why --apply must not run, told before the password is asked for; null when it may. */
function refusal(args: ParsedArgs, d: Deps): string | null {
  if (!createUserSchema.safeParse(args).success) return INVALID;
  return targetRefusal(d.explicitUrl);
}

const NOT_READ = {
  empty: 'no password was given',
  mismatch: 'the two passwords differ',
  cancelled: 'cancelled',
  'unusable-key':
    'a key that cannot be part of a password was pressed (an arrow key, Tab or Esc)',
} as const;

const REFUSED = {
  'invalid-input': INVALID,
  'weak-password': 'the password is refused',
  'password-required': 'a password is required with --apply',
  exists:
    'an account with that e-mail already exists (a deleted one, or one that differs only in letter case, counts)',
} as const;

const refuse = (why: string): 1 => {
  console.error(`user:create: ${why}; nothing changed`);
  return 1;
};

/** Creates the user (or says what would be created) and prints the outcome. */
async function create(
  d: Deps,
  args: ParsedArgs,
  password: string | undefined
): Promise<number> {
  const db = d.createDb();
  try {
    const result = await createUser(db, {
      args,
      ...(password === undefined ? {} : { password }),
      apply: args.apply,
      operator: currentOperator(),
    });
    // `=== false`: without strictNullChecks a truthiness test does not narrow the union
    if (result.ok === false)
      return refuse(
        [REFUSED[result.reason], ...(result.errors ?? [])].join('; ')
      );
    console.log(
      result.applied
        ? `user ${result.userId} created with role ${result.role}`
        : `would create a ${result.role} user (dry-run; add --apply to create it)`
    );
    return 0;
  } catch (error) {
    console.error(`user:create failed: ${failureOf(error)}`);
    return 1;
  } finally {
    // a failing disconnect must not replace the result (and its error can quote the connection)
    await db.$disconnect().catch(() => undefined);
  }
}

export async function main(
  argv: string[],
  deps: Partial<Deps> = {}
): Promise<number> {
  const d = { ...defaultDeps(), ...deps };
  const args = parseArgs(argv);
  if (!args) {
    console.error(USAGE);
    return 1;
  }
  // Which database this acts on (host and name only, no credentials), before the password is asked for
  console.log(`database: ${describeTarget(d.env['DATABASE_URL'])}`);
  if (args.email !== args.email.toLowerCase())
    console.log(
      'note: the address has upper-case letters; login and invitations need exactly the same letters'
    );
  if (!args.apply) return create(d, args, undefined);
  const why = refusal(args, d);
  if (why) return refuse(why);
  const read = await readNewPassword(d.stdin, d.stderr);
  if (read.ok === false) return refuse(NOT_READ[read.reason]);
  return create(d, args, read.password);
}

/* v8 ignore next 2 -- the entry point when run with tsx; main() is what the tests call */
if (process.argv[1]?.endsWith('user-create.ts'))
  void main(process.argv.slice(2)).then(code => process.exit(code));
