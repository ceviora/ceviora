import { randomUUID } from 'node:crypto';
import type {
  NotificationChannel,
  Prisma,
  Severity,
} from '@/lib/generated/prisma/client';
import type { prisma } from '@/app/lib/prisma';
import type { NotificationPreferenceUpdateInput } from '@/app/lib/notifications/preference-schema';
import { getDefaultSettings } from '@/app/lib/notifications/default-settings';
import {
  SECRET_KEYS,
  mergeSecrets,
} from '@/app/lib/notifications/preference-redact';

/** What a write needs of a validated preference (the socket's and the HTTP route's inputs both fit) */
export interface PreferenceWrite {
  channel: NotificationChannel;
  isEnabled: boolean;
  settings?: object | undefined;
  severityFilter?: Severity[] | undefined;
  schedule?: object | undefined;
}

/**
 * Arguments of `prisma.notificationSetting.upsert` for one validated preference. A field the client left out is not
 * written on update (`settings` / `severityFilter` / `schedule` keys are absent, so the stored value stays); a new
 * row gets `defaultSettings` (`{}` when none is given) and `severityFilter: []`.
 */
export function buildPreferenceUpsert(
  userId: string,
  pref: PreferenceWrite,
  defaultSettings: object = {}
) {
  const schedule = pref.schedule as Prisma.InputJsonObject | undefined;
  return {
    where: { userId_channel: { userId, channel: pref.channel } },
    update: {
      isEnabled: pref.isEnabled,
      ...(pref.settings !== undefined && {
        settings: pref.settings as Prisma.InputJsonObject,
      }),
      ...(pref.severityFilter !== undefined && {
        severityFilter: pref.severityFilter,
      }),
      ...(schedule !== undefined && { schedule }),
    },
    create: {
      userId,
      channel: pref.channel,
      isEnabled: pref.isEnabled,
      settings: (pref.settings ?? defaultSettings) as Prisma.InputJsonObject,
      severityFilter: pref.severityFilter ?? [],
      ...(schedule !== undefined && { schedule }),
    },
  };
}

/** A save that carries settings of a channel with secrets (Slack, webhook): its omitted secrets are merged with the stored row */
export function needsSecretMerge(
  pref: Pick<NotificationPreferenceUpdateInput, 'channel' | 'settings'>
): boolean {
  return pref.settings !== undefined && SECRET_KEYS[pref.channel] !== undefined;
}

/**
 * The one write of a notification preference, for POST /api/notifications/preferences and every save of the socket
 * event `notifications:update-preferences`. A field the request left out is not written. A new row without settings
 * gets the channel's default settings. Returns the stored row.
 *
 * For Slack and webhook settings a URL the request left out keeps the stored value and `null` clears it; webhook
 * headers are never stored (`mergeSecrets` writes `{}`). In one transaction: the row is first made to exist (`INSERT ... ON CONFLICT DO NOTHING`, so that a row
 * that is not there yet can be locked too), then locked (`SELECT ... FOR UPDATE`), read, merged and written. Two
 * saves of one row, the first one included, are therefore serialized and cannot overwrite each other's merge.
 */
export async function savePreference(
  db: typeof prisma,
  userId: string,
  pref: NotificationPreferenceUpdateInput
) {
  const defaults = getDefaultSettings(pref.channel);
  if (!needsSecretMerge(pref)) {
    return db.notificationSetting.upsert(
      buildPreferenceUpsert(userId, pref, defaults)
    );
  }
  return db.$transaction(async tx => {
    // The values of a new row are the ones `create` of the upsert would give it (the channel's default settings, as
    // the merge has not run yet). `id` and `updatedAt` have no default in the database (Prisma fills them).
    const fresh = buildPreferenceUpsert(
      userId,
      { ...pref, settings: undefined },
      defaults
    ).create;
    await tx.$executeRaw`INSERT INTO notification_settings (id, "userId", channel, "isEnabled", settings, "severityFilter", "createdAt", "updatedAt")
      VALUES (${randomUUID()}, ${userId}, ${pref.channel}::"NotificationChannel", ${fresh.isEnabled}, ${JSON.stringify(fresh.settings)}::jsonb, ${fresh.severityFilter}::"Severity"[], now(), now())
      ON CONFLICT ("userId", channel) DO NOTHING`;
    await tx.$queryRaw`SELECT id FROM notification_settings WHERE "userId" = ${userId} AND channel = ${pref.channel}::"NotificationChannel" FOR UPDATE`;
    const stored = await tx.notificationSetting.findUnique({
      where: { userId_channel: { userId, channel: pref.channel } },
      select: { settings: true },
    });
    const settings = mergeSecrets(
      pref.channel,
      pref.settings as Record<string, unknown>,
      stored?.settings
    );
    return tx.notificationSetting.upsert(
      buildPreferenceUpsert(userId, { ...pref, settings }, defaults)
    );
  });
}
