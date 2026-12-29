/**
 * Request shapes of /api/admin/news-feeds. The URL is checked twice on a write: its shape here, then
 * `checkNewsFeedUrl` in the service (which answers with the closed reason code).
 */
import { z } from 'zod';

export const FEED_NAME_MAX = 100;
export const FEED_URL_MAX = 2048;

const NameSchema = z
  .string()
  .trim()
  .min(1)
  .max(FEED_NAME_MAX)
  // no control characters (a name is shown in a list and written to the audit log)
  .regex(/^[^\p{Cc}]+$/u);

export const CreateNewsFeedSchema = z
  .object({
    name: NameSchema,
    url: z.string().min(1).max(FEED_URL_MAX),
    /** The registrant confirms the feed's terms of use and robots.txt allow this fetch. */
    termsAcknowledged: z.literal(true),
  })
  .strict();

/** `url` is not here on purpose: a feed's URL cannot change. */
export const UpdateNewsFeedSchema = z
  .object({
    isActive: z.boolean().optional(),
    name: NameSchema.optional(),
  })
  .strict()
  .refine(value => value.isActive !== undefined || value.name !== undefined);

export const FeedIdSchema = z.string().uuid();
