/**
 * ADR-0024 pillar 2: what is done to a string from outside (a feed, a news item) before it is stored or shown. Every
 * title, key and URL of an incident goes through here before the database sees it.
 */
import { createHash } from 'node:crypto';
import { truncateToColumn } from '@/app/lib/notifications/user-notifications';

import { INCIDENT_TITLE_MAX } from './limits';

export { INCIDENT_TITLE_MAX };
export const SOURCE_KEY_MAX = 255;
export const SOURCE_URL_MAX = 2048;

/**
 * C0 / C1 controls (tab, CR and LF are handled first: they become a space), DEL, soft hyphen, Arabic letter mark,
 * zero-width and bidi marks and isolates, word joiner and invisible operators, the BOM, and the Unicode tag characters.
 */
const REMOVE =
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff\u{e0000}-\u{e007f}]/gu;
// String.prototype.toWellFormed is ES2024, which the server tsconfig does not target (same as osv-record.ts).
const LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const LINE_SPACE = /[\t\n\r\u2028\u2029]+/g;

/** NFC; no control, bidi or zero-width character; a run of tab / CR / LF is one space; no lone surrogate; trimmed. */
export function cleanText(input: string): string {
  return input
    .normalize('NFC')
    .replace(LONE_SURROGATE, '\uFFFD')
    .replace(LINE_SPACE, ' ')
    .replace(REMOVE, '')
    .replace(/ {2,}/g, ' ')
    .trim();
}

export function cleanTitle(input: string): string {
  return truncateToColumn(cleanText(input), INCIDENT_TITLE_MAX);
}

/**
 * The key of an item in its source: cleaned, and the sha256 of the cleaned value when it does not fit the column (an
 * item that is too long is stored, not dropped: dropping it would be a missed detection). Empty when there is nothing.
 */
export function cleanSourceKey(input: string): string {
  const text = cleanText(input);
  if (text.length === 0) return '';
  return Array.from(text).length > SOURCE_KEY_MAX
    ? `sha256:${createHash('sha256').update(text).digest('hex')}`
    : text;
}

/** The URL (normalised by URL) when it is https and fits the column; null otherwise. Never javascript:, data: or http:. */
export function httpsUrlOrNull(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const text = cleanText(input);
  if (text.length === 0 || text.length > SOURCE_URL_MAX) return null;
  try {
    const url = new URL(text);
    if (url.protocol !== 'https:') return null;
    return url.href.length <= SOURCE_URL_MAX ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * The URL when it is https and its host is exactly one of `domains` (a link that is shown to a team as the vendor's own
 * must be on the vendor's domains: an item link from a feed is not trusted as such). No credentials either.
 */
export function httpsUrlOnDomains(
  input: unknown,
  domains: readonly string[]
): string | null {
  const href = httpsUrlOrNull(input);
  if (href === null) return null;
  const url = new URL(href);
  if (url.username || url.password) return null;
  return domains.includes(url.hostname.toLowerCase()) ? href : null;
}

/** The key of an item with no guid and no link: the hash of what identifies it (its title and its date, if it has one). */
export function derivedSourceKey(
  title: string,
  publishedAt: Date | null
): string {
  const basis = JSON.stringify([
    title,
    publishedAt ? publishedAt.toISOString() : null,
  ]);
  return `sha256:${createHash('sha256').update(basis).digest('hex')}`;
}
