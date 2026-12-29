import { z } from 'zod';
import { NotificationChannel, Severity } from '@/lib/generated/prisma/client';
import {
  UnsafeOutboundUrlError,
  checkOutboundUrl,
  checkSlackWebhookUrl,
} from '@/lib/security/outbound-url';
import { isSlackWebhookHostUrl } from '@/app/lib/notifications/send-failure';
import { WEBHOOK_URL_IS_SLACK } from '@/app/lib/notifications/send-failure-codes';

export { WEBHOOK_URL_IS_SLACK };

/**
 * The schema of a notification preference, shared by POST /api/notifications/preferences and the socket event
 * `notifications:update-preferences` (`notificationPreferencesUpdateSchema` is another name for the list schema). A
 * webhook may leave its `url` and `headers` out (the stored URL is kept). `settings` is a union discriminated by
 * `channel`, each `.strict()`: the webhook and Slack URLs are checked here (https, no credentials, not an internal
 * host / IP literal; Slack only hooks.slack.com/services/), and again, with DNS, right before every send
 * (lib/security/outbound-url.ts).
 */

const refineWith =
  (check: (value: unknown) => unknown) =>
  (value: string, ctx: z.RefinementCtx) => {
    try {
      check(value);
    } catch (error) {
      if (!(error instanceof UnsafeOutboundUrlError)) throw error;
      ctx.addIssue({ code: 'custom', message: 'URL not allowed' });
    }
  };

const webhookUrl = z
  .url({ protocol: /^https$/ })
  .max(2048)
  .superRefine(refineWith(v => checkOutboundUrl(v)))
  .superRefine((value, ctx) => {
    if (isSlackWebhookHostUrl(value))
      ctx.addIssue({ code: 'custom', message: WEBHOOK_URL_IS_SLACK });
  });
const slackUrl = z
  .url({ protocol: /^https$/ })
  .max(2048)
  .superRefine(refineWith(checkSlackWebhookUrl));
const shortText = (max: number) => z.string().max(max);

// E-mail, SMS and in-app have no settings (ADR-0031: the e-mail switch is the row's `isEnabled`, the address is the
// account's own, and no SMS is sent): an empty object only
const noSettings = z.object({}).strict();
const slackSettings = z
  .object({
    webhookUrl: slackUrl.nullable().optional(),
  })
  .strict();
const webhookSettings = z
  .object({
    url: webhookUrl.nullable().optional(),
    method: z.literal('POST').optional(),
    headers: z
      .record(shortText(100), shortText(1000))
      .refine(h => Object.keys(h).length <= 20, 'too many headers')
      .nullable()
      .optional(),
    includeMetadata: z.boolean().optional(),
  })
  .strict();

const common = {
  isEnabled: z.boolean(),
  severityFilter: z.array(z.enum(Severity)).max(5).optional(),
  schedule: z
    .record(shortText(100), z.unknown())
    .refine(v => JSON.stringify(v).length <= 10_000, 'schedule too large')
    .optional(),
};

const pref = <C extends NotificationChannel, S extends z.ZodType>(
  channel: C,
  settings: S
) =>
  z
    .object({
      channel: z.literal(channel),
      settings: settings.optional(),
      ...common,
    })
    .strict();

const emailPref = pref(NotificationChannel.EMAIL, noSettings);
const slackPref = pref(NotificationChannel.SLACK, slackSettings);
const smsPref = pref(NotificationChannel.SMS, noSettings);
const inAppPref = pref(NotificationChannel.IN_APP, noSettings);

/** At most one entry per channel. */
const onePerChannel = <T extends z.ZodType<{ channel: string }>>(item: T) =>
  z
    .array(item)
    .max(Object.keys(NotificationChannel).length)
    .refine(list => new Set(list.map(p => p.channel)).size === list.length, {
      message: 'duplicate channel',
    });

export const notificationPreferenceSchema = z.discriminatedUnion('channel', [
  emailPref,
  slackPref,
  pref(NotificationChannel.WEBHOOK, webhookSettings),
  smsPref,
  inAppPref,
]);

export const notificationPreferencesSchema = onePerChannel(
  notificationPreferenceSchema
);

/**
 * The save over HTTP (POST /api/notifications/preferences) and the socket event use the same schema (an alias of the
 * one above): a webhook may leave its `url` and `headers` out, and the server then keeps the stored URL; `null`
 * clears it.
 */
export const notificationPreferencesUpdateSchema =
  notificationPreferencesSchema;

export type NotificationPreferenceInput = z.infer<
  typeof notificationPreferenceSchema
>;
export type NotificationPreferencesInput = z.infer<
  typeof notificationPreferencesSchema
>;
export type NotificationPreferenceUpdateInput = NotificationPreferenceInput;
