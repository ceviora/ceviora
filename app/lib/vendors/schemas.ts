/**
 * ADR-0024 pillar 2: the strict schemas of the two Json columns of `saas_vendors` (`sources`, `revokePlaybook`) and the
 * rule for `domains`. The one module every writer and every reader goes through: a value is parsed when it is written
 * and again when it is read, and a value that does not parse is treated as absent (fail-closed: the vendor is not
 * fetched, the steps are not shown) instead of being used as far as it goes.
 *
 * A URL is accepted only when it is https, has no credentials, query, fragment or explicit port, and its host is
 * (exactly) one of the vendor's `domains`: the same list `safeOutboundFetch` receives as `allowedHosts`, so a source
 * that passes here can be fetched and one that does not pass is never fetched. A feed that needs a header or a token
 * cannot be expressed: unknown keys (`headers`, `auth`, ...) are refused.
 */
import { z } from 'zod';
import {
  checkOutboundUrl,
  UnsafeOutboundUrlError,
} from '@/lib/security/outbound-url';

import {
  ALIAS_MAX,
  ALIAS_MIN,
  DOMAIN_MAX,
  MAX_ALIASES,
  MAX_DOMAINS,
  MAX_PLAYBOOK_STEPS,
  MAX_SOURCES,
  PLAYBOOK_TEXT_MAX,
  URL_MAX,
} from './limits';

export {
  ALIAS_MAX,
  ALIAS_MIN,
  DOMAIN_MAX,
  MAX_ALIASES,
  MAX_DOMAINS,
  MAX_PLAYBOOK_STEPS,
  MAX_SOURCES,
  PLAYBOOK_TEXT_MAX,
  URL_MAX,
};

const HOSTNAME =
  /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** The domains of a vendor, lower-cased and de-duplicated; null when any entry is not a plain hostname (fail-closed). */
export function parseDomains(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_DOMAINS)
    return null;
  const out = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') return null;
    const host = item.trim().toLowerCase();
    if (host.length > DOMAIN_MAX || !HOSTNAME.test(host)) return null;
    out.add(host);
  }
  return [...out];
}

/** Aliases are compared as text, never as a pattern; this only bounds them. A bad entry fails the whole list. */
export function parseAliases(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_ALIASES)
    return null;
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') return null;
    const alias = item.normalize('NFC').trim();
    const length = Array.from(alias).length;
    if (
      length < ALIAS_MIN ||
      length > ALIAS_MAX ||
      /[\u0000-\u001f\u007f-\u009f]/.test(alias)
    )
      return null;
    out.push(alias);
  }
  return out;
}

/** True when `raw` is an https URL on one of `domains`, without credentials, query, fragment or port. */
export function isVendorUrl(
  raw: unknown,
  domains: readonly string[]
): raw is string {
  if (typeof raw !== 'string' || raw.length > URL_MAX) return false;
  // `new URL('https://a/x?').search` is '': look at the text too
  if (raw.includes('?') || raw.includes('#')) return false;
  try {
    const url = checkOutboundUrl(raw, { allowedHosts: domains });
    return url.search === '' && url.hash === '' && url.port === '';
  } catch (error) {
    if (error instanceof UnsafeOutboundUrlError) return false;
    throw error;
  }
}

export interface VendorSource {
  url: string;
  kind: 'rss' | 'atom';
}
export interface PlaybookStep {
  text: string;
  url?: string;
}

/** Characters a playbook step must not carry: controls and bidi / zero-width marks (the text is shown as plain text). */
const HIDDEN =
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/;

export function vendorSourcesSchema(domains: readonly string[]) {
  return z
    .array(
      z.strictObject({
        url: z
          .string()
          .refine(
            v => isVendorUrl(v, domains),
            'url must be https on one of the vendor domains, with no credentials or query'
          ),
        kind: z.enum(['rss', 'atom']),
      })
    )
    .max(MAX_SOURCES);
}

export function revokePlaybookSchema(domains: readonly string[]) {
  return z
    .array(
      z.strictObject({
        text: z
          .string()
          .min(1)
          .max(PLAYBOOK_TEXT_MAX)
          .refine(
            v => !HIDDEN.test(v),
            'text has control or hidden characters'
          ),
        url: z
          .string()
          .refine(
            v => isVendorUrl(v, domains),
            'url must be https on one of the vendor domains'
          )
          .optional(),
      })
    )
    .max(MAX_PLAYBOOK_STEPS);
}

export type Parsed<T> = { ok: true; value: T } | { ok: false };

/** Writer and reader: `sources` of a vendor with these `domains`. A bad value is `{ ok: false }`, never a partial one. */
export function parseVendorSources(
  raw: unknown,
  domains: unknown
): Parsed<VendorSource[]> {
  const d = parseDomains(domains);
  if (!d) return { ok: false };
  const result = vendorSourcesSchema(d).safeParse(raw);
  return result.success ? { ok: true, value: result.data } : { ok: false };
}

export function parseRevokePlaybook(
  raw: unknown,
  domains: unknown
): Parsed<PlaybookStep[]> {
  const d = parseDomains(domains);
  if (!d) return { ok: false };
  const result = revokePlaybookSchema(d).safeParse(raw);
  return result.success ? { ok: true, value: result.data } : { ok: false };
}
