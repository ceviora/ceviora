/**
 * The User-Agent the news fetch sends. Light on purpose (no Prisma, no parser): the admin API shows it to the person who
 * registers a feed, so the feed's owner can see who is fetching.
 */
import { z } from 'zod';
import pkg from '@/package.json';
import { logger } from '@/app/lib/monitoring/logger';

const contactUrlSchema = z
  .string()
  .max(200)
  .refine(value => /^[\x21-\x7e]+$/.test(value) && !/[()]/.test(value))
  .refine(value => {
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && !url.username && !url.password;
    } catch {
      return false;
    }
  });

/** The product token the news fetch sends, and the one robots.txt is read for (RFC 9309). */
export const ROBOTS_PRODUCT_NAME = 'Ceviora-RSS';

/** True when CEVIORA_CONTACT_URL is set to a valid https URL (the value is neither logged nor returned). */
export function isContactUrlConfigured(
  contactUrl: string | undefined = process.env.CEVIORA_CONTACT_URL
): boolean {
  const value = contactUrl?.trim();
  return Boolean(value) && contactUrlSchema.safeParse(value).success;
}

/**
 * `Ceviora-RSS/<version> (+<url>)` when CEVIORA_CONTACT_URL is a valid https URL, else `Ceviora-RSS/<version>`.
 * An invalid value is ignored with a warning; the value itself is not logged.
 */
export function buildUserAgent(
  contactUrl: string | undefined = process.env.CEVIORA_CONTACT_URL
): string {
  const base = `${ROBOTS_PRODUCT_NAME}/${pkg.version}`;
  const value = contactUrl?.trim();
  if (!value) return base;
  const parsed = contactUrlSchema.safeParse(value);
  if (!parsed.success) {
    logger.warn(
      '[RSSCrawler] CEVIORA_CONTACT_URL is not a valid https URL; ignoring it'
    );
    return base;
  }
  return `${base} (+${parsed.data})`;
}
