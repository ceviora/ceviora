/**
 * The demo data (scripts/demo/seed-demo.ts) is loaded only into the database of `./ceviora demo`. It is a separate seed from
 * prisma/seed.ts and does not loosen prisma/seed-guard.ts: this file adds conditions, all of which must hold.
 *
 *  1. The explicit mark `CEVIORA_DEMO_SEED=load-the-demo-data` is in the environment (docker-compose.demo.yml sets it for
 *     the one-off `seed` service only; nothing else does).
 *  2. The database in DATABASE_URL is named `ceviora_demo` and is reached through the compose service name `postgres`.
 *  3. The database holds nothing but the demo: no team except the demo team, no user except the demo users.
 *
 * The messages name no secret. Pure functions, so that a test can try every refusal without a database.
 */
export const DEMO_SEED_ENV = 'CEVIORA_DEMO_SEED';
export const DEMO_SEED_VALUE = 'load-the-demo-data';
export const DEMO_DATABASE = 'ceviora_demo';
const DEMO_DATABASE_HOST = 'postgres';
export const DEMO_TEAM_SLUG = 'demo-team';
export const DEMO_ADMIN_EMAIL = 'demo@example.com';
export const DEMO_TEAMMATE_EMAIL = 'teammate@example.com';
const DEMO_EMAILS: ReadonlySet<string> = new Set([
  DEMO_ADMIN_EMAIL,
  DEMO_TEAMMATE_EMAIL,
]);

/** The host and the database name of a PostgreSQL URL, or null when it does not read plainly. */
export function demoDatabaseTarget(
  url: string | undefined
): { host: string; database: string } | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:')
      return null;
    if (parsed.searchParams.has('host') || parsed.searchParams.has('dbname'))
      return null;
    const match = /^\/([^/@]+)$/.exec(parsed.pathname);
    if (!match || !parsed.hostname) return null;
    return { host: parsed.hostname, database: decodeURIComponent(match[1]!) };
  } catch {
    return null;
  }
}

/** Why the demo data must not be loaded (before any write), or null when it may. */
export function demoSeedRefusal(input: {
  env: Readonly<Record<string, string | undefined>>;
  /**
   * The slugs of the teams and the emails of the users that the database holds now. Given before the demo data is
   * written (condition 3); left out only to ask whether the seed may connect at all.
   */
  teamSlugs?: readonly string[];
  userEmails?: readonly string[];
  /** `select current_database()` */
  currentDatabase: string;
}): string | null {
  const { env } = input;
  if (env[DEMO_SEED_ENV] !== DEMO_SEED_VALUE)
    return `the demo data is loaded only by ./ceviora demo (${DEMO_SEED_ENV} is not set)`;
  const target = demoDatabaseTarget(env['DATABASE_URL']);
  if (!target) return 'DATABASE_URL is not set, or does not read plainly';
  if (target.database !== DEMO_DATABASE || target.host !== DEMO_DATABASE_HOST)
    return `the database is not the demo database (${DEMO_DATABASE} on the host ${DEMO_DATABASE_HOST})`;
  if (input.currentDatabase !== DEMO_DATABASE)
    return 'the connected database is not the demo database';
  if (input.teamSlugs?.some(slug => slug !== DEMO_TEAM_SLUG))
    return 'the database already has a team that is not the demo team';
  if (input.userEmails?.some(email => !DEMO_EMAILS.has(email)))
    return 'the database already has a user that is not a demo user';
  return null;
}
