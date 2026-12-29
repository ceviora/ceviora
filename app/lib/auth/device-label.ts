/**
 * The device label of a session (ADR-0027): "Chrome · macOS", worked out from the User-Agent header once, at login, and
 * the only thing of the header that is stored. It is built only from the closed vocabulary below, so no text an
 * attacker chooses reaches the database or the screen. The raw header and the IP address are never stored.
 * Pure (no Node or Next.js import): the sessions screen shares it.
 */

export const DEVICE_BROWSERS = [
  'Edge',
  'Opera',
  'Firefox',
  'Chrome',
  'Safari',
  'curl',
] as const;
export const DEVICE_SYSTEMS = [
  'Windows',
  'Android',
  'iOS',
  'macOS',
  'ChromeOS',
  'Linux',
] as const;

/** Upper bound on the stored label; the longest the vocabulary can make is "Firefox · ChromeOS" (18). */
export const DEVICE_LABEL_MAX = 32;
/** Only this much of the header is read. */
export const USER_AGENT_READ_MAX = 512;

export type DeviceBrowser = (typeof DEVICE_BROWSERS)[number];
export type DeviceSystem = (typeof DEVICE_SYSTEMS)[number];

const SEPARATOR = ' · ';

const ALL_LABELS: ReadonlySet<string> = new Set([
  ...DEVICE_BROWSERS,
  ...DEVICE_SYSTEMS,
  ...DEVICE_BROWSERS.flatMap(b =>
    DEVICE_SYSTEMS.map(s => `${b}${SEPARATOR}${s}`)
  ),
]);

/** "Chrome · Windows" from a User-Agent; null when nothing in the vocabulary is recognized. */
export function describeUserAgent(
  userAgent: string | null | undefined
): string | null {
  if (!userAgent) return null;
  const ua = userAgent.slice(0, USER_AGENT_READ_MAX);
  const browser: DeviceBrowser | null = /Edg\/|EdgA\/|EdgiOS\//.test(ua)
    ? 'Edge'
    : /OPR\/|Opera/.test(ua)
      ? 'Opera'
      : /Firefox\/|FxiOS\//.test(ua)
        ? 'Firefox'
        : /Chrome\/|CriOS\//.test(ua)
          ? 'Chrome'
          : /Safari\//.test(ua)
            ? 'Safari'
            : /curl\//.test(ua)
              ? 'curl'
              : null;
  const system: DeviceSystem | null = /Windows/.test(ua)
    ? 'Windows'
    : /Android/.test(ua)
      ? 'Android'
      : /iPhone|iPad|iOS/.test(ua)
        ? 'iOS'
        : /Mac OS X|Macintosh/.test(ua)
          ? 'macOS'
          : /CrOS/.test(ua)
            ? 'ChromeOS'
            : /Linux|X11/.test(ua)
              ? 'Linux'
              : null;
  const parts = [browser, system].filter(Boolean);
  return parts.length > 0 ? parts.join(SEPARATOR) : null;
}

/** True only for a string made of the vocabulary exactly ("Chrome · macOS", "Safari", "Linux"). */
export function isDeviceLabel(value: unknown): value is string {
  return typeof value === 'string' && ALL_LABELS.has(value);
}

/** What the sessions screen shows: a stored label as it is, anything else (an old row) parsed as a User-Agent. */
export function describeAgent(userAgent: string | null): string | null {
  return isDeviceLabel(userAgent) ? userAgent : describeUserAgent(userAgent);
}
