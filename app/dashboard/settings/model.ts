import type { Messages } from '@/app/lib/i18n/messages';
import { format } from '@/app/lib/i18n/messages';
import {
  last4KeyOf,
  maskedKeyOf,
  maskDestination,
  setKeyOf,
  urlKeyOf,
} from '@/app/lib/notifications/preference-redact';
import {
  TEST_FAILURE_CODES,
  WEBHOOK_URL_IS_SLACK,
  type TestFailureCode,
} from '@/app/lib/notifications/send-failure-codes';
import { isObject } from '../_shared/http';

type Text = Messages['settings'];

export const NAME_MAX = 100;
export const PASSWORD_MIN = 12;

/** What a failed change request means to the person, from the HTTP status alone */
export type Failure =
  | 'unauthorized'
  | 'rateLimited'
  | 'notFound'
  | 'invalid'
  | 'server'
  | 'network';

export function failureOf(status: number): Failure {
  if (status === 0) return 'network';
  if (status === 401) return 'unauthorized';
  if (status === 429) return 'rateLimited';
  if (status === 404) return 'notFound';
  if (status === 400) return 'invalid';
  return 'server';
}

/** The sentence for a failure that has no screen-specific words (400 and 404 are the caller's) */
export function failureText(
  t: Text,
  failure: Failure,
  retryAfter: number | null = null
): string {
  switch (failure) {
    case 'unauthorized':
      return t.err.unauthorized;
    case 'rateLimited':
      return format(t.err.rateLimited, {
        wait: retryAfter
          ? format(t.err.rateLimitedWait, {
              minutes: Math.max(1, Math.ceil(retryAfter / 60)),
            })
          : '',
      });
    case 'network':
      return t.err.network;
    case 'invalid':
    case 'notFound':
      return t.err.invalid;
    default:
      return t.err.server;
  }
}

// ---- password ----

/**
 * The 400 of the password change lists English policy messages (`errors`). Each known one becomes a sentence of the
 * dictionary; nothing from the server is shown as it is. Returns [] for a body without a list.
 */
export function passwordProblems(body: unknown, t: Text['password']): string[] {
  const list = isObject(body) && Array.isArray(body.errors) ? body.errors : [];
  const found = new Set<string>();
  for (const raw of list) {
    if (typeof raw !== 'string') continue;
    if (raw === 'Current password is incorrect') found.add(t.currentWrong);
    else if (/at least \d+ characters/.test(raw)) found.add(t.tooShort);
    else if (/uppercase/.test(raw)) found.add(t.needUpper);
    else if (/lowercase/.test(raw)) found.add(t.needLower);
    else if (/one number/.test(raw)) found.add(t.needNumber);
    else if (/special character/.test(raw)) found.add(t.needSpecial);
    else if (/common patterns/.test(raw)) found.add(t.predictable);
    else if (/must be different/.test(raw)) found.add(t.same);
    else if (/can only be changed once/.test(raw)) found.add(t.tooSoon);
  }
  return [...found];
}

// ---- sessions ----

export interface SessionItem {
  id: string;
  isCurrent: boolean;
  lastActivity: string | null;
  createdAt: string | null;
  expiresAt: string | null;
  userAgent: string | null;
}

const text = (v: unknown): string | null =>
  typeof v === 'string' && v !== '' ? v : null;

export function readSessions(body: unknown): SessionItem[] | undefined {
  if (!isObject(body) || !Array.isArray(body.sessions)) return undefined;
  const items: SessionItem[] = [];
  for (const raw of body.sessions) {
    if (!isObject(raw) || typeof raw.id !== 'string') return undefined;
    items.push({
      id: raw.id,
      isCurrent: raw.isCurrent === true,
      lastActivity: text(raw.lastActivity),
      createdAt: text(raw.createdAt),
      expiresAt: text(raw.expiresAt),
      userAgent: text(raw.userAgent),
    });
  }
  return items;
}

/** "Chrome · Windows": a stored device label as it is, an older value parsed as a User-Agent; null when unknown */
export { describeAgent } from '@/app/lib/auth/device-label';

// ---- notification preferences ----

export const CHANNELS = ['EMAIL', 'SLACK', 'WEBHOOK'] as const;
export type Channel = (typeof CHANNELS)[number];

export interface PreferenceItem {
  channel: string;
  isEnabled: boolean;
  settings: Record<string, unknown>;
  severityFilter: string[];
}

/** What POST /api/notifications/preferences takes for one channel */
export interface PreferenceInput {
  channel: Channel;
  isEnabled: boolean;
  settings?: Record<string, unknown>;
  severityFilter: string[];
}

/** The list the screen loads: the preferences, and whether incidents reach Slack and webhooks (ADR-0031 section 4) */
export interface PreferenceList {
  items: PreferenceItem[];
  /** True only when the server says so (an older or silent server means off) */
  externalNotify: boolean;
  /** No notice of a finding is sent in this environment, whatever is saved here */
  noticesOff?: boolean;
}

export function readPreferenceList(body: unknown): PreferenceList | undefined {
  const items = readPreferences(body);
  if (items === undefined) return undefined;
  return {
    items,
    externalNotify: isObject(body) && body.externalNotify === true,
    ...(isObject(body) && body.noticesOff === true ? { noticesOff: true } : {}),
  };
}

export function readPreferences(body: unknown): PreferenceItem[] | undefined {
  if (!isObject(body) || !Array.isArray(body.preferences)) return undefined;
  const items: PreferenceItem[] = [];
  for (const raw of body.preferences) {
    if (!isObject(raw) || typeof raw.channel !== 'string') return undefined;
    items.push({
      channel: raw.channel,
      isEnabled: raw.isEnabled === true,
      settings: isObject(raw.settings) ? raw.settings : {},
      severityFilter: Array.isArray(raw.severityFilter)
        ? raw.severityFilter.filter((v): v is string => typeof v === 'string')
        : [],
    });
  }
  return items;
}

export const findPreference = (
  list: PreferenceItem[],
  channel: Channel
): PreferenceItem =>
  list.find(p => p.channel === channel) ?? {
    channel,
    // a person with no saved row gets e-mail (the server's default, ADR-0031); Slack and webhook are off
    isEnabled: channel === 'EMAIL',
    settings: {},
    severityFilter: [],
  };

/** Only these keys may go back to the server (its schema is strict); the rest of what was stored is kept as it is */
export function pick(
  source: Record<string, unknown>,
  keys: readonly string[]
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) if (source[key] !== undefined) out[key] = source[key];
  return out;
}

export const isHttpsUrl = (value: string): boolean => {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
};

// ---- the forms of the three channels ----

export type Draft = Record<string, string | boolean>;

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

export function toDraft(channel: Channel, pref: PreferenceItem): Draft {
  switch (channel) {
    case 'EMAIL':
      // only the switch: the address is the account's own and there is no digest (ADR-0031)
      return { enabled: pref.isEnabled };
    case 'SLACK':
      return {
        enabled: pref.isEnabled,
        // the saved URL is a secret: the form never holds it, only a new value the person types
        webhookUrl: '',
        editUrl: storedUrl(channel, pref) === '',
      };
    case 'WEBHOOK':
      return {
        enabled: pref.isEnabled,
        url: '',
        editUrl: storedUrl(channel, pref) === '',
      };
  }
}

/**
 * What the screen knows of the saved destination URL of a channel ('' for email or when none). The server never
 * sends the URL: it sends `<key>Set` and `<key>Last4`, and this is then `…` and the last 4 characters. If a response
 * did carry the URL, it is only shown hidden (see maskDestination) and never sent back.
 */
export function storedUrl(channel: Channel, pref: PreferenceItem): string {
  const key = urlKeyOf(channel);
  if (key === null) return '';
  const raw = str(pref.settings[key]);
  if (raw !== '') return raw;
  // right after a save on this screen: the address with its secret part already hidden (never sent by the server)
  const masked = str(pref.settings[maskedKeyOf(key)]);
  if (masked !== '') return masked;
  return pref.settings[setKeyOf(key)] === true
    ? `…${str(pref.settings[last4KeyOf(key)])}`
    : '';
}

/** The code of a failed test send, when the body carries one of the closed set (anything else is not shown) */
export function testFailureCode(body: unknown): TestFailureCode | null {
  if (!isObject(body)) return null;
  return (
    TEST_FAILURE_CODES.find((code: TestFailureCode) => code === body.code) ??
    null
  );
}

/** True when the rejection of a save (400) says the webhook URL is a Slack Incoming Webhook URL */
export function isSlackUrlRejection(body: unknown): boolean {
  return (
    isObject(body) &&
    Array.isArray(body.details) &&
    body.details.some(
      issue => isObject(issue) && issue.message === WEBHOOK_URL_IS_SLACK
    )
  );
}

/** The one field a server rejection (400) is about, per channel */
export const MAIN_FIELD: Record<Exclude<Channel, 'EMAIL'>, string> = {
  SLACK: 'webhookUrl',
  WEBHOOK: 'url',
};

/** Checks before sending (the server stays the authority); a key of the result is a field with a problem */
export function validateDraft(
  channel: Channel,
  draft: Draft,
  t: Text['notify'],
  pref: PreferenceItem
): Record<string, string> {
  const out: Record<string, string> = {};
  const enabled = draft.enabled === true;
  if (channel === 'EMAIL') return out;
  const key = MAIN_FIELD[channel];
  const url = str(draft[key]).trim();
  // empty: the saved URL stays (it is sent back as it is)
  if (url === '') {
    if (enabled && storedUrl(channel, pref) === '') out[key] = t.urlRequired;
  } else if (!isHttpsUrl(url)) {
    out[key] = t.notHttps;
  }
  return out;
}

/**
 * The body for one channel. A secret (the URL, the headers) is sent only when the person typed a new URL: left out,
 * the server keeps the saved one, and `null` (which would clear it) is never sent from here.
 */
export function toInput(
  channel: Channel,
  draft: Draft,
  pref: PreferenceItem
): PreferenceInput {
  const base = {
    channel,
    isEnabled: draft.enabled === true,
    severityFilter: pref.severityFilter,
  };
  const s = pref.settings;
  // e-mail sends only the switch: the saved settings stay as they are (the server keeps what a request leaves out)
  if (channel === 'EMAIL') return base;
  if (channel === 'SLACK') {
    const url = str(draft.webhookUrl).trim();
    // nothing typed: the saved URL stays (the server keeps what a request leaves out), and a stale key is dropped
    return { ...base, settings: url === '' ? {} : { webhookUrl: url } };
  }
  const url = str(draft.url).trim();
  // nothing saved and nothing typed: only the switch is saved
  if (url === '' && storedUrl(channel, pref) === '') return base;
  const kept: Record<string, unknown> = {};
  if (s.method === 'POST') kept.method = 'POST';
  if (typeof s.includeMetadata === 'boolean')
    kept.includeMetadata = s.includeMetadata;
  return { ...base, settings: url === '' ? kept : { ...kept, url } };
}

/**
 * What the server holds after a save, as the screen's own copy. The row of the 200 response (`saved`) is the truth:
 * its `<key>Set` / `<key>Last4` / `headerNames` are used as they are (the merge rules are the server's, not rebuilt
 * here). The screen adds only the hidden address of a URL that was just typed. Without such a row (a correct server
 * always sends one), what the screen showed before stays.
 */
export function savedPreference(
  input: PreferenceInput,
  before: PreferenceItem,
  saved?: PreferenceItem
): PreferenceItem {
  const settings = { ...(saved ?? before).settings };
  const key = urlKeyOf(input.channel);
  const typed = key === null || !input.settings ? '' : str(input.settings[key]);
  if (key !== null && typed !== '') {
    // the typed address replaces whatever was shown (a whole URL of an older response is dropped, never kept)
    delete settings[key];
    settings[maskedKeyOf(key)] = maskDestination(typed);
  }
  return {
    channel: input.channel,
    isEnabled: input.isEnabled,
    settings,
    severityFilter: input.severityFilter,
  };
}

// ---- the list of sessions: this device first, then the others newest first, a few by default ----

export const SESSIONS_SHOWN = 5;

/**
 * The sessions as the screen groups them: this device first (always shown, even when it is old), then the others,
 * newest first. By default only the newest SESSIONS_SHOWN others are listed; `hidden` is how many are left out.
 */
export function groupSessions(
  sessions: SessionItem[],
  expanded: boolean
): { current: SessionItem[]; others: SessionItem[]; hidden: number } {
  const sorted = [...sessions].sort((a, b) =>
    (b.lastActivity ?? '').localeCompare(a.lastActivity ?? '')
  );
  const current = sorted.filter(s => s.isCurrent);
  const rest = sorted.filter(s => !s.isCurrent);
  // the limit counts the whole list (this device is listed apart, so it is only counted here): this device takes a place only when it is among the newest
  const newest = new Set(sorted.slice(0, SESSIONS_SHOWN));
  const others = expanded ? rest : rest.filter(s => newest.has(s));
  return { current, others, hidden: rest.length - others.length };
}

/** "3 days ago" in the language of the screen; null for a missing or invalid time. `now` is passed in (a test fixes it). */
export function relativeTime(
  iso: string | null,
  locale: string,
  now: number
): string | null {
  if (!iso) return null;
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return null;
  const seconds = Math.round((then - now) / 1000);
  const units: [Intl.RelativeTimeFormatUnit, number][] = [
    ['day', 86_400],
    ['hour', 3_600],
    ['minute', 60],
  ];
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
  for (const [unit, size] of units)
    if (Math.abs(seconds) >= size)
      return rtf.format(Math.trunc(seconds / size), unit);
  return rtf.format(0, 'minute');
}

// ---- the state of a notification destination ----

/**
 * `on`: it notifies; `off`: set up but switched off; `unset`: Slack or webhook with no saved URL (nothing to send to);
 * `testOnly`: Slack or webhook that is on, while the server's switch for incidents is off (ADR-0031 section 4): only
 * the test send reaches it
 */
export type ChannelState = 'on' | 'off' | 'unset' | 'testOnly';

export function channelState(
  channel: Channel,
  saved: PreferenceItem,
  externalNotify = false
): ChannelState {
  if (channel !== 'EMAIL' && storedUrl(channel, saved) === '') return 'unset';
  if (!saved.isEnabled) return 'off';
  return channel !== 'EMAIL' && !externalNotify ? 'testOnly' : 'on';
}

// ---- the settings navigation ----

export const SETTINGS_BASE = '/dashboard/settings';

/** A path is the page of an item when it is the item's path or below it (the account item is only its own path) */
export function isCurrentSettingsPath(pathname: string, href: string): boolean {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  return href === SETTINGS_BASE
    ? path === SETTINGS_BASE
    : path === href || path.startsWith(`${href}/`);
}
