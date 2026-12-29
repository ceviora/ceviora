/**
 * ADR-0031: which saved notification preferences the senders honour.
 *
 * The e-mail switch of the settings screen is honoured for the e-mail of a confirmed vendor incident and of a
 * malicious finding: a person whose saved `EMAIL` row has `isEnabled = false` gets none. A person with no row is "on"
 * (the screen shows e-mail as on for them, and mail was always sent). The e-mail of a suspicious submission is not
 * covered (suspicious-delivery.ts): it is sent whatever the setting says, and the screen says so.
 *
 * Fail open: when the preferences cannot be read, nobody is opted out. These are security notifications, and a read
 * error must not silence them.
 */
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { logger } from '@/app/lib/monitoring/logger';

type Db = Pick<PrismaClient, 'notificationSetting'>;

/** The ids (of `userIds`) whose saved e-mail setting is off. One query per call. */
export async function emailOptedOut(
  db: Db,
  userIds: readonly string[]
): Promise<Set<string>> {
  if (userIds.length === 0) return new Set();
  try {
    const rows = await db.notificationSetting.findMany({
      where: {
        userId: { in: [...userIds] },
        channel: 'EMAIL',
        isEnabled: false,
      },
      select: { userId: true },
    });
    return new Set(rows.map(row => row.userId));
  } catch (error) {
    logger.error(
      'Could not read the e-mail preferences; the e-mail is sent',
      { metadata: { users: userIds.length } },
      error as Error
    );
    return new Set();
  }
}

/**
 * The ids (of `users`) that may be sent an incident e-mail now: the address is verified and the person has not switched
 * e-mail off. `enabled` false (the notification has no e-mail at all, or a cap says so) gives nobody and asks nothing.
 * One query per call.
 */
export async function mailableUserIds(
  db: Db,
  users: ReadonlyArray<{ id: string; emailVerified?: boolean | null }>,
  options: { enabled: boolean }
): Promise<Set<string>> {
  if (!options.enabled) return new Set();
  const verified = users.filter(u => u.emailVerified);
  const optedOut = await emailOptedOut(
    db,
    verified.map(u => u.id)
  );
  return new Set(verified.filter(u => !optedOut.has(u.id)).map(u => u.id));
}
