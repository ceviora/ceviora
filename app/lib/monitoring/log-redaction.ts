/**
 * Masks secrets and PII before anything reaches a log line. Shared by every logger in the app
 * (app/lib/logger.ts, app/api/_lib/logger.ts, app/lib/monitoring/isomorphic-logger.ts) so that the
 * rules cannot drift apart again. Runs in the browser too, so it must not import Node modules.
 *
 * Logging is synchronous, so every rule here must stay linear in the input: strings are cut to
 * MAX_STRING_LENGTH first, each pattern is anchored with a look-behind so that a long run of word
 * characters is tried from one position only, and repeats are bounded.
 */

export const REDACTED = '[REDACTED]';

const MAX_DEPTH = 8;
const MAX_STRING_LENGTH = 16_384;
const MAX_ARRAY_ITEMS = 100;
const MAX_OBJECT_KEYS = 200;

// Keys are compared after lower-casing and dropping everything but letters and digits, so
// `apiKey`, `api_key`, `X-API-Key` and `API-KEY` are all the same key.
const SENSITIVE_KEYS = new Set([
  'authorization',
  'proxyauthorization',
  'cookie',
  'cookies',
  'setcookie',
  'passwordhash',
  'otp',
  'totp',
  'mfacode',
  'sessionid',
  'sid',
  'connectionstring',
  'databaseurl',
  'redisurl',
  'dsn',
  'tokens',
  'secrets',
  'passwords',
  'apikeys',
]);

// ...or keys that end in one of these (`accessToken`, `jwtSecret`, `newPassword`, `secretAccessKey`, ...).
// Only the end of the key counts: `tokenType`, `maxTokens` and `passwordPolicy` stay readable.
const SENSITIVE_KEY_SUFFIX =
  /(password|passwd|passphrase|secret|token|apikey|accesskey|accesskeyid|secretkey|encryptionkey|signingkey|privatekey|privatekeypem|credential|credentials|signature)$/;

export function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  return (
    SENSITIVE_KEYS.has(normalized) || SENSITIVE_KEY_SUFFIX.test(normalized)
  );
}

function passesLuhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let digit = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
  }
  return sum % 10 === 0;
}

type Replacement = string | ((match: string, ...groups: string[]) => string);

// Secrets in free text. Applied first; key=value pairs (below) come next, then PII.
const CREDENTIAL_RULES: Array<[RegExp, Replacement]> = [
  // PEM private keys
  [
    /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----[\s\S]*?-----END [A-Z ]{0,40}PRIVATE KEY-----/g,
    '[PEM_REDACTED]',
  ],
  // Whole Authorization / Cookie header values, whatever the scheme (`Token abc`, `sid=..; other=..`)
  [
    /(?<![A-Za-z0-9_-])((?:proxy-)?authorization|set-cookie|cookie)(["']?\s*[:=]\s*)[^\r\n"]{1,4096}/gi,
    (_m, name: string, separator: string) => `${name}${separator}${REDACTED}`,
  ],
  // Bearer tokens, and Basic credentials (base64 with a digit or padding, so "Basic configuration" stays)
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, `Bearer ${REDACTED}`],
  [
    /\bBasic\s+(?=[A-Za-z0-9+/]{0,512}[0-9+/=])[A-Za-z0-9+/]{8,512}={0,2}/gi,
    `Basic ${REDACTED}`,
  ],
  // Ceviora project tokens (cvr_<prefix>_<secret><checksum>, ADR-0023): the prefix is kept to tell tokens apart
  [/(cvr_[0-9a-f]{16}_)[A-Za-z0-9_-]{20,64}/g, `$1${REDACTED}`],
  // GitHub tokens (ADR-0026): ghp_ / gho_ / ghu_ / ghs_ / ghr_ (the prefix says what it is, so it is kept) and
  // fine-grained personal access tokens
  [/(?<![A-Za-z0-9_])(gh[pousr]_)[A-Za-z0-9]{20,}/g, `$1${REDACTED}`],
  [/(?<![A-Za-z0-9_])(github_pat_)[A-Za-z0-9_]{20,}/g, `$1${REDACTED}`],
  // A JWT anywhere in the text
  [
    /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g,
    '[JWT_REDACTED]',
  ],
  // OAuth callback query values (GitHub App install: `?code=...&state=...`): one-time secrets in a URL
  [/([?&](?:code|state)=)[^&\s"'#]{1,2048}/gi, `$1${REDACTED}`],
  // Credentials inside a URL: scheme://user:password@host, with or without a user (`redis://:pw@host`).
  // The password runs to the last `@` before the host, so `u:p@ss@host` is masked whole.
  [
    /(?<![A-Za-z0-9+.-])([a-z][a-z0-9+.-]{0,30}:\/\/)([^\s:/@]{0,256}):([^\s/]{1,512})@/gi,
    `$1$2:${REDACTED}@`,
  ],
];

const PII_RULES: Array<[RegExp, Replacement]> = [
  [
    /(?<![a-zA-Z0-9._%+-])[a-zA-Z0-9._%+-]{1,64}@[a-zA-Z0-9-]{1,63}(?:\.[a-zA-Z0-9-]{1,63}){0,8}\.[a-zA-Z]{2,24}(?![a-zA-Z])/g,
    '[EMAIL_REDACTED]',
  ],
  // Card numbers only when they pass the Luhn check, so epoch milliseconds and numeric ids stay readable
  [
    /(?<![\d-])\d(?:[ -]?\d){12,18}(?![\d-])/g,
    (match: string) => {
      const digits = match.replace(/\D/g, '');
      return digits.length >= 13 && passesLuhn(digits)
        ? '[PII_REDACTED]'
        : match;
    },
  ],
  // SSN only in its written form
  [/(?<![\d-])\d{3}-\d{2}-\d{4}(?![\d-])/g, '[PII_REDACTED]'],
];

// key=value / "key": "value" pairs (JSON, escaped JSON, query strings, env dumps). Which keys count is decided by
// isSensitiveKey, the same rule as for object keys. Only the key and separator are matched; the value is read only
// for a sensitive key, so a harmless pair (`https://...`, `"body": "..."`) never swallows a secret pair inside it.
const KEY_SEPARATOR =
  /(?<![A-Za-z0-9_.-])(\\?["']?)([A-Za-z0-9_.-]{1,64})\1(\s*[:=]\s*)/g;
const KEY_VALUE =
  /\\"(?:[^"\\]|\\[^"]){0,4096}\\"|"(?:[^"\\]|\\.){0,4096}"|'[^']{0,4096}'|[^\s,&;}"'\\]{1,4096}/y;

function redactKeyValues(text: string): string {
  let out = '';
  let copiedUpTo = 0;
  KEY_SEPARATOR.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = KEY_SEPARATOR.exec(text)) !== null) {
    const valueStart = match.index + match[0].length;
    if (!isSensitiveKey(match[2])) continue;
    KEY_VALUE.lastIndex = valueStart;
    const value = KEY_VALUE.exec(text);
    if (!value) continue;
    out += text.slice(copiedUpTo, valueStart) + REDACTED;
    copiedUpTo = valueStart + value[0].length;
    KEY_SEPARATOR.lastIndex = copiedUpTo;
  }
  return out + text.slice(copiedUpTo);
}

export function redactString(value: string): string {
  let result =
    value.length > MAX_STRING_LENGTH
      ? `${value.slice(0, MAX_STRING_LENGTH)}…[TRUNCATED ${value.length - MAX_STRING_LENGTH} chars]`
      : value;
  for (const [pattern, replacement] of CREDENTIAL_RULES)
    result = result.replace(pattern, replacement as string);
  result = redactKeyValues(result);
  for (const [pattern, replacement] of PII_RULES)
    result = result.replace(pattern, replacement as string);
  return result;
}

export interface RedactedError {
  name: string;
  message: string;
  stack?: string;
  [key: string]: unknown;
}

function redactUnderKey(value: unknown): unknown {
  // A flag such as `hasPassword: true` says nothing about the secret itself
  if (value === null || value === undefined || typeof value === 'boolean')
    return value;
  return REDACTED;
}

function redactField(
  key: string,
  value: unknown,
  seen: WeakSet<object>,
  depth: number
): unknown {
  return isSensitiveKey(key)
    ? redactUnderKey(value)
    : redactValue(value, seen, depth);
}

function redactErrorValue(
  error: Error,
  seen: WeakSet<object>,
  depth: number
): RedactedError {
  const out: RedactedError = {
    name: error.name,
    message: redactString(error.message ?? ''),
    ...(error.stack ? { stack: redactString(error.stack) } : {}),
  };
  // Own fields such as Prisma's `code` / `meta` or a Node error's `code` / `syscall`
  for (const [key, entry] of Object.entries(error)) {
    if (key in out) continue;
    out[key] = redactField(key, entry, seen, depth + 1);
  }
  const cause = (error as { cause?: unknown }).cause;
  if (cause !== undefined && !('cause' in out))
    out.cause = redactValue(cause, seen, depth + 1);
  return out;
}

function redactValue(
  value: unknown,
  seen: WeakSet<object>,
  depth: number
): unknown {
  if (typeof value === 'string') return redactString(value);
  // GitHub ids are BigInt (ADR-0026): JSON.stringify throws on one, so a log line carries them as strings
  if (typeof value === 'bigint') return value.toString();
  if (value === null || typeof value !== 'object') return value;

  if (value instanceof Date)
    return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString();
  if (typeof URL !== 'undefined' && value instanceof URL)
    return redactString(value.href);
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value))
    return `[Binary ${value.byteLength} bytes]`;

  // Logged objects can be cyclic (parser errors that point back at the parser, sockets, ...). `seen` holds only the
  // objects on the current path, so an object that is merely referenced twice is still written out twice.
  if (seen.has(value)) return '[Circular]';
  if (depth >= MAX_DEPTH) return '[Truncated]';
  seen.add(value);
  try {
    if (value instanceof Error) return redactErrorValue(value, seen, depth);

    if (Array.isArray(value)) {
      const items = value
        .slice(0, MAX_ARRAY_ITEMS)
        .map(item => redactValue(item, seen, depth + 1));
      if (value.length > MAX_ARRAY_ITEMS)
        items.push(`[+${value.length - MAX_ARRAY_ITEMS} more]`);
      return items;
    }

    // fetch / NextRequest headers keep their entries out of Object.entries
    if (typeof Headers !== 'undefined' && value instanceof Headers) {
      const headers: Record<string, unknown> = {};
      value.forEach((headerValue, headerName) => {
        headers[headerName] = isSensitiveKey(headerName)
          ? REDACTED
          : redactString(headerValue);
      });
      return headers;
    }
    if (value instanceof Map) {
      const out: Record<string, unknown> = {};
      for (const [key, entry] of value)
        out[String(key)] = redactField(String(key), entry, seen, depth + 1);
      return out;
    }
    if (value instanceof Set) return redactValue([...value], seen, depth);

    // Values that know their own JSON form (Prisma Decimal, ...); JSON.stringify would have used it too
    const toJSON = (value as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === 'function')
      return redactValue(toJSON.call(value), seen, depth + 1);

    const out: Record<string, unknown> = {};
    const entries = Object.entries(value);
    for (const [key, entry] of entries.slice(0, MAX_OBJECT_KEYS)) {
      out[key] = redactField(key, entry, seen, depth + 1);
    }
    if (entries.length > MAX_OBJECT_KEYS)
      out['…'] = `[+${entries.length - MAX_OBJECT_KEYS} more keys]`;
    return out;
  } finally {
    seen.delete(value);
  }
}

/** Masks a value for logging. Never throws: a value that cannot be read (a throwing getter) becomes '[Unloggable]'. */
export function redact(value: unknown): unknown {
  try {
    return redactValue(value, new WeakSet(), 0);
  } catch {
    return '[Unloggable]';
  }
}

/** Masks one field of a log record: the whole value when the key names a secret, otherwise its contents. */
export function redactEntry(key: string, value: unknown): unknown {
  try {
    return redactField(key, value, new WeakSet(), 0);
  } catch {
    return '[Unloggable]';
  }
}

export function redactError(error: Error): RedactedError {
  try {
    return redactErrorValue(error, new WeakSet([error]), 0);
  } catch {
    return { name: 'Error', message: '[Unloggable]' };
  }
}
