/**
 * The one-time cleanup of what older versions stored for notifications and that nothing reads any more (ADR-0031).
 * In `notification_settings.settings`: the EMAIL, SMS and IN_APP rows have no settings at all (their schema is an empty
 * object), so no key list is kept for them and the whole `settings` is emptied to `{}` (a known key, an unknown key, a
 * nested key and a value that is not an object, such as a JSON null, an array or a string, all end as `{}`); in the
 * SLACK rows `channel`, `username` and `iconEmoji` are removed (the `webhookUrl` stays). In `notification_logs` the
 * rows of the SMS channel are deleted: older versions wrote the recipient phone number there. `email` and
 * `phoneNumber` are personal data that no longer have a purpose. No other channel and no other key of SLACK is
 * touched. Idempotent: a row that is already `{}` (or a SLACK row without the keys) is not touched again. Dry-run
 * counts only. Used by scripts/notification-legacy-settings-cleanup.ts.
 */
import { Prisma, type PrismaClient } from '@/lib/generated/prisma/client';

type Db = Pick<PrismaClient, '$queryRaw' | '$executeRaw'>;

/** The SLACK keys that are removed: the one list that the count and the UPDATE both use */
const SLACK_KEYS = ['channel', 'username', 'iconEmoji'] as const;

/** The counts of one run, one field per step (`rows` is the EMAIL channel; the name is from the first version) */
export interface LegacySettingsCleanupResult {
  /** notification_settings rows of the EMAIL channel whose settings were not `{}` */
  rows: number;
  /** notification_settings rows of the SLACK channel that held one of the keys */
  slackRows: number;
  /** notification_settings rows of the SMS channel whose settings were not `{}` */
  smsRows: number;
  /** notification_settings rows of the IN_APP channel whose settings were not `{}` */
  inAppRows: number;
  /** notification_logs rows of the SMS channel (their recipient is a phone number) */
  smsLogRows: number;
}

/** What the count, the change and the recount of one step share: the table and the WHERE clause */
interface Step {
  count: Prisma.Sql;
  change: Prisma.Sql;
}

const channelIs = (channel: string) =>
  Prisma.sql`channel = ${channel}::"NotificationChannel"`;

function step(
  table: 'notification_settings' | 'notification_logs',
  where: Prisma.Sql,
  change: (table: Prisma.Sql, where: Prisma.Sql) => Prisma.Sql
): Step {
  const from = Prisma.raw(table);
  return {
    count: Prisma.sql`SELECT count(*) AS n FROM ${from} WHERE ${where}`,
    change: change(from, where),
  };
}

/**
 * A channel with no settings: anything but `{}` goes. `IS DISTINCT FROM` (not `<>`) so that a value `<>` cannot
 * compare, a SQL NULL, is also caught; a JSON null, an array and a string are `<> '{}'` anyway. The column is NOT NULL,
 * so the NULL case is a guard only.
 */
const emptied = (channel: 'EMAIL' | 'SMS' | 'IN_APP') =>
  step(
    'notification_settings',
    Prisma.sql`${channelIs(channel)} AND settings IS DISTINCT FROM '{}'::jsonb`,
    (from, where) =>
      Prisma.sql`UPDATE ${from} SET settings = '{}'::jsonb WHERE ${where}`
  );

const slackKeys = Prisma.sql`ARRAY[${Prisma.join([...SLACK_KEYS])}]::text[]`;

const withoutSlackKeys = Prisma.sql`settings - ${slackKeys}`;
const slackWhere = Prisma.sql`${channelIs('SLACK')} AND jsonb_typeof(settings) = 'object'
  AND jsonb_exists_any(settings, ${slackKeys})`;

/**
 * One step per result field: a missing or an extra field is a type error. The order is the order they run and are
 * reported (EMAIL, SLACK, SMS, IN_APP, the SMS log; the existing tests rely on it).
 */
const STEPS = {
  rows: emptied('EMAIL'),
  slackRows: step(
    'notification_settings',
    slackWhere,
    (from, where) =>
      Prisma.sql`UPDATE ${from} SET settings = ${withoutSlackKeys} WHERE ${where}`
  ),
  smsRows: emptied('SMS'),
  inAppRows: emptied('IN_APP'),
  smsLogRows: step(
    'notification_logs',
    channelIs('SMS'),
    (from, where) => Prisma.sql`DELETE FROM ${from} WHERE ${where}`
  ),
} satisfies Record<keyof LegacySettingsCleanupResult, Step>;

export class LegacySettingsLeftError extends Error {
  constructor() {
    super('Rows that should have been cleaned are left');
    this.name = 'LegacySettingsLeftError';
  }
}

/** Runs one query per step in order; STEPS is exhaustive, so the result has every field */
async function perStep(
  run: (step: Step) => Promise<number>
): Promise<LegacySettingsCleanupResult> {
  const entries: [string, number][] = [];
  for (const [field, s] of Object.entries(STEPS))
    entries.push([field, await run(s)]);
  return Object.fromEntries(entries) as unknown as LegacySettingsCleanupResult;
}

const counts = (db: Db) =>
  perStep(async s => {
    const found = await db.$queryRaw<{ n: bigint }[]>(s.count);
    return Number(found[0]?.n ?? 0);
  });

/**
 * Counts (dry-run) or changes (apply) the rows of every step; `apply` then counts what is left and fails if anything
 * is.
 */
export async function cleanupLegacyNotificationSettings(
  db: Db,
  apply: boolean
): Promise<LegacySettingsCleanupResult> {
  if (!apply) return counts(db);
  const result = await perStep(s => db.$executeRaw(s.change));
  const left = await counts(db);
  if (Object.values(left).some(n => n > 0)) throw new LegacySettingsLeftError();
  return result;
}
