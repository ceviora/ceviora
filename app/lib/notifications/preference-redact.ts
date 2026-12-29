/**
 * What leaves the server about a stored notification preference. A Slack Incoming Webhook URL, a webhook URL and
 * its headers (an `Authorization` value, for one) are credentials of a third party: the URLs go in and never come
 * back out, and headers are accepted but no longer stored. The response, the socket events and the screen only learn whether one is saved, its last 4 characters, and
 * the header names.
 *
 * `settings` is an allow-list: only the keys named in PUBLIC_KEYS leave (a key stored by an older version, or by
 * hand, is never echoed). The knowledge of which keys are secret lives here and nowhere else.
 */
import { isObject } from '@/app/lib/type-utils';

/** The keys of `settings` that are shown as they are, per channel */
export const PUBLIC_KEYS: Record<string, readonly string[]> = {
  EMAIL: [],
  SLACK: [],
  WEBHOOK: ['method', 'includeMetadata'],
  SMS: [],
  IN_APP: [],
};

/** The secret keys of each channel: the destination URL, and (webhook) the headers */
export const SECRET_KEYS: Record<string, readonly string[]> = {
  SLACK: ['webhookUrl'],
  WEBHOOK: ['url', 'headers'],
};

/** The destination URL key of a channel (the first secret key; null for a channel without secrets) */
export const urlKeyOf = (channel: string): string | null =>
  SECRET_KEYS[channel]?.[0] ?? null;

/** What the response says in place of a URL key: that one is saved, its last 4 characters */
export const setKeyOf = (key: string) => `${key}Set`;
export const last4KeyOf = (key: string) => `${key}Last4`;
/** Only the screen makes this one (the address with its secret part hidden, right after a save); the server never sends it */
export const maskedKeyOf = (key: string) => `${key}Masked`;
/** The names of the saved headers (webhook) */
export const HEADER_NAMES_FIELD = 'headerNames';

const last4 = (value: string) => value.slice(-4);

const HEADER_NAME_MAX = 100;
const HEADER_NAMES_MAX = 20;

/** Header names that may be shown: strings, at most 100 characters, at most 20 of them */
const shownNames = (names: unknown[]): string[] =>
  names
    .filter(
      (n): n is string => typeof n === 'string' && n.length <= HEADER_NAME_MAX
    )
    .slice(0, HEADER_NAMES_MAX);

/** The names of the saved headers: from the headers themselves, or from an already redacted `headerNames` */
function headerNamesOf(source: Record<string, unknown>): string[] {
  if (isObject(source['headers']))
    return shownNames(Object.keys(source['headers']).sort());
  const names = source[HEADER_NAMES_FIELD];
  return Array.isArray(names) ? shownNames(names) : [];
}

/** `<key>Set` and `<key>Last4` of a URL, from the URL or from an already redacted pair (the last 4 characters only) */
function urlSummary(
  source: Record<string, unknown>,
  key: string
): Record<string, unknown> {
  const raw = source[key];
  const tail = source[last4KeyOf(key)];
  const set =
    typeof raw === 'string' ? raw !== '' : source[setKeyOf(key)] === true;
  const shown =
    typeof raw === 'string' && raw !== ''
      ? last4(raw)
      : set && typeof tail === 'string'
        ? last4(tail)
        : null;
  return { [setKeyOf(key)]: set, [last4KeyOf(key)]: shown };
}

/**
 * The public settings of one channel, and in place of the secrets: `<url key>Set`, `<url key>Last4` and, for a
 * webhook, `headerNames`. Applying it to an already redacted value gives the same value.
 */
export function redactSettings(
  channel: string,
  settings: unknown
): Record<string, unknown> {
  const source = isObject(settings) ? settings : {};
  const out: Record<string, unknown> = {};
  for (const key of PUBLIC_KEYS[channel] ?? [])
    if (source[key] !== undefined) out[key] = source[key];
  const key = urlKeyOf(channel);
  if (key === null) return out;
  Object.assign(out, urlSummary(source, key));
  if (channel === 'WEBHOOK') out[HEADER_NAMES_FIELD] = headerNamesOf(source);
  return out;
}

/**
 * A destination URL as the screen shows it and as a log keeps it: the address with its secret part hidden and the
 * last 4 characters kept (`https://hooks.slack.com/services/…XXXX`). One form for both, so that a destination on the
 * screen can be matched with the same one in the logs. Applying it to its own result gives the same result: a value
 * already in the hidden form (`…` and at most 4 characters) is kept, anything longer is hidden again, and a value whose
 * origin is opaque (`mailto:`, `tel:`, `host:port/…`) is hidden whole.
 */
export function maskDestination(value: string): string {
  // the type says string, but a destination read back from JSON (a job, a stored row) may be anything: a value that is
  // not a string shows nothing at all (fail closed), and never throws
  if (typeof value !== 'string') return '…';
  // already in the hidden form: `…` and at most the 4 characters `last4` keeps (counted the same way)
  if (value.startsWith('…') && value.length <= 5) return value;
  try {
    const url = new URL(value);
    // an opaque origin (`mailto:`, `tel:`, `host:port/…` read as a scheme) is not an address to show: hide it whole
    if (url.origin === 'null') throw new Error('opaque origin');
    const lead = url.pathname.split('/')[1] === 'services' ? '/services/' : '/';
    return `${url.origin}${lead}…${last4(value)}`;
  } catch {
    return `…${last4(value)}`;
  }
}

/**
 * What a delivery log keeps as the recipient: for a channel whose destination is a secret (`SECRET_KEYS`: a Slack or
 * webhook URL) the `maskDestination` form (the origin, `/services/` for Slack, and the last 4 characters), the value as
 * it is for the others (an email address).
 */
export function loggedRecipient(channel: string, recipient: string): string {
  // an unknown name that reads as defined (a name from the object prototype) is masked too: fail closed
  return SECRET_KEYS[channel] !== undefined
    ? maskDestination(recipient)
    : recipient;
}

/** One preference (a row, or the input of a save) as the client may see it */
export function redactPreference<T extends { channel: string }>(pref: T): T {
  const settings = (pref as { settings?: unknown }).settings;
  if (settings === undefined) return pref;
  return { ...pref, settings: redactSettings(pref.channel, settings) };
}

/**
 * Webhook headers are no longer accepted (the webhook channel sends none of them): whatever a save sends, and
 * whatever was stored, ends as `{}`. A row that never had the key stays without it.
 */
function emptyHeaders(
  out: Record<string, unknown>,
  sent: Record<string, unknown>,
  before: Record<string, unknown>
): void {
  if (sent['headers'] !== undefined || before['headers'] !== undefined)
    out['headers'] = {};
  else delete out['headers'];
}

/**
 * The settings to store for a save. A secret the request left out (undefined) keeps the stored value; `null`
 * clears it. Webhook headers are the exception (see emptyHeaders).
 */
export function mergeSecrets(
  channel: string,
  sent: Record<string, unknown>,
  stored: unknown
): Record<string, unknown> {
  const before = isObject(stored) ? stored : {};
  const out: Record<string, unknown> = { ...sent };
  for (const key of SECRET_KEYS[channel] ?? []) {
    if (key === 'headers') continue;
    if (sent[key] !== undefined) {
      if (sent[key] === null) out[key] = null;
    } else if (before[key] !== undefined) {
      out[key] = before[key];
    } else {
      delete out[key];
    }
  }
  if (channel === 'WEBHOOK') emptyHeaders(out, sent, before);
  return out;
}
