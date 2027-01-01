// Detection rules of `ceviora-credentials`. Pure data and pure functions: no I/O, no dependencies.
//
// The default rules are the precise ones (a fixed prefix plus a checksum or a strict shape). The entropy rule is
// opt-in (--entropy) because it is the one that produces false positives.
//
// How examples and fixtures are told apart from real secrets (placeholderReason below). A match is dropped when
//   - the value contains a word that marks it as an example: example, sample, dummy, placeholder, changeme, redacted,
//     fake, "your-token", "replace-me", "insert", todo / fixme;
//   - the value contains a run of x (xxxx), of * or of ., a `<...>` / `${...}` / `{{...}}` / `%VAR%` template;
//   - the match is directly wrapped in `<...>`, `${...}` or `{{...}}` in the line;
//   - the value is trivially regular: 8 or more of the same character in a row, fewer than 6 distinct characters, or
//     a counting sequence (0123456789, abcdefghij);
//   - the value is a Ceviora token whose checksum does not verify: that format is ours, so it was never issued.
// A value with a verified checksum (GitHub, npm, Ceviora) skips the example-word test: it is a real token.
// A GitHub / npm shape whose checksum does NOT verify is not dropped: the algorithm is not confirmed against issued
// tokens, so it is reported one severity lower and marked unverified.
// Files are NOT excluded by name (tests/, fixtures/): a real key committed to a test file is a real leak.
// The body of a private key has its own test: see private-key.mjs.
// A line can still be suppressed on purpose with `ceviora-credentials-ignore` (see secret-scan.mjs).

import { isExampleKey, placeholderReason } from './example-value.mjs';
import {
  AFTER_ESCAPE,
  KEY_START,
  KEY_WORDS,
  oncePerLine,
  unescape,
} from './key-text.mjs';
import {
  bodyInLine,
  ENCODED_KEY,
  encodedKey,
  isClosed,
  keyEnd,
  keyState,
} from './private-key.mjs';

export { placeholderReason };

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(text) {
  let crc = 0xffffffff;
  for (const byte of Buffer.from(text))
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** 6 base62 characters of the CRC-32 of `text` (the checksum of GitHub, npm and Ceviora tokens). */
export function base62Checksum(text) {
  let value = crc32(text);
  let out = '';
  for (let i = 0; i < 6; i++) {
    out = BASE62[value % 62] + out;
    value = Math.floor(value / 62);
  }
  return out;
}

/** `ghp_` / `npm_` + 30 characters of entropy + 6 characters of checksum over the entropy. */
function validPrefixed36(secret) {
  const body = secret.slice(secret.indexOf('_') + 1);
  return (
    body.length === 36 && base62Checksum(body.slice(0, 30)) === body.slice(30)
  );
}

/** `cvr_<16 hex>_<43 base64url><6 base62>`: same format and checksum as app/api/_lib/auth/project-token.ts. */
function validCeviora(secret) {
  return (
    base62Checksum(secret.slice(0, secret.length - 6)) === secret.slice(-6)
  );
}

function decodeJsonSegment(segment) {
  try {
    const parsed = JSON.parse(
      Buffer.from(segment, 'base64url').toString('utf8')
    );
    return parsed !== null &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed)
      ? parsed
      : null;
  } catch {
    return null;
  }
}

function validJwt(secret) {
  const [header, payload] = secret.split('.');
  const h = decodeJsonSegment(header);
  return (
    h !== null &&
    typeof h.alg === 'string' &&
    decodeJsonSegment(payload) !== null
  );
}

const AWS_KEY_ID = /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])/g;
export function shannonEntropy(text) {
  const counts = new Map();
  for (const ch of text) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values())
    h -= (n / text.length) * Math.log2(n / text.length);
  return h;
}

const SUSPICIOUS_KEY =
  /secret|token|passw|pwd|api[_-]?key|private|credential|auth|signature|salt|key/i;
const BENIGN_KEY =
  /(?:hash|checksum|digest|integrity|sha\d*|etag|uuid|guid|commit|revision|nonce)$/i;
const LOCKFILE =
  /(?:^|\/)(?:pnpm-lock\.yaml|package-lock\.json|yarn\.lock|bun\.lockb?|Cargo\.lock|poetry\.lock|go\.sum|composer\.lock)$/;

function validEntropy(secret, ctx, match) {
  const key = match[1];
  if (LOCKFILE.test(ctx.path) || BENIGN_KEY.test(key)) return false;
  if (/^(?:sha\d+-|\.{0,2}\/|[A-Za-z]+:\/\/)/.test(secret)) return false;
  const suspicious = SUSPICIOUS_KEY.test(key);
  const hex = /^[0-9a-fA-F]+$/.test(secret);
  const h = shannonEntropy(secret);
  if (hex) return suspicious && secret.length >= 32 && h >= 3.0;
  const mixed =
    /[a-z]/.test(secret) && /[A-Z]/.test(secret) && /\d/.test(secret);
  return mixed && h >= (suspicious ? 3.8 : 4.5);
}

/** Says whether a match of `regex` that is not itself an example stands within `distance` lines (each is read once). */
function nearby(regex, distance) {
  const named = oncePerLine(line =>
    Array.from(line.matchAll(regex)).some(m => !placeholderReason(m[0]))
  );
  return ({ lines, index }) => {
    const to = Math.min(lines.length - 1, index + distance);
    for (let i = Math.max(0, index - distance); i <= to; i++)
      if (named(lines, i)) return true;
    return false;
  };
}
const awsKeyIdNearby = nearby(AWS_KEY_ID, 3);
const serviceAccountNearby = nearby(/"type"\s*:\s*"service_account"/g, 40);

function validAwsSecret(secret, ctx) {
  if (!(/[A-Z]/.test(secret) && /[a-z]/.test(secret) && /\d/.test(secret)))
    return false;
  return awsKeyIdNearby(ctx);
}

// a quote, also as strings inside strings write it: \\", \\u0022, \\x22
const QUOTE = `(?:\\\\*["']|\\\\{1,8}(?:u00|x)2[27]|%2[27]|&(?:quot|#3[49]|#x2[27]);)`;
const COLON = '(?::|%3[Aa])';
const JWK_TYPE = new RegExp(
  `(?:(?<![A-Za-z0-9])|${AFTER_ESCAPE})kty${QUOTE}?\\s*${COLON}\\s*${QUOTE}?(?:RSA|EC|OKP)\\b`,
  'g'
);
const NEAR = 8_000; // characters: the numbers of an RSA key of 4096 bits have 5,000
/** Where the types of JSON Web Keys stand in a line. */
const jwkTypes = oncePerLine(line =>
  Array.from(line.matchAll(JWK_TYPE), m => m.index)
);

/** `"d"` of a JSON Web Key: its type stands next to it, in the same object (RFC 7518, RFC 8037). */
function validJwk(secret, ctx, _match, end) {
  if (isExampleKey(secret)) return false;
  const own = jwkTypes(ctx.lines, ctx.index);
  let low = 0; // the first type that is not too far in front of the key
  let high = own.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (own[middle] < end - NEAR) low = middle + 1;
    else high = middle;
  }
  if (own[low] <= end + NEAR) return true;
  const from = Math.max(0, ctx.index - 40);
  const to = Math.min(ctx.lines.length - 1, ctx.index + 40);
  for (let i = from; i <= to; i++)
    if (ctx.lines[i].length < NEAR && jwkTypes(ctx.lines, i).length > 0)
      return true;
  return false;
}

const BECH32 = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';

/** The checksum of Bech32 (BIP 173), which an age identity ends with. */
function validBech32(text) {
  const lower = text.toLowerCase();
  const one = lower.lastIndexOf('1');
  const prefix = [...lower.slice(0, one)].map(c => c.charCodeAt(0));
  const values = [
    ...prefix.map(c => c >> 5),
    0,
    ...prefix.map(c => c & 31),
    ...[...lower.slice(one + 1)].map(c => BECH32.indexOf(c)),
  ];
  let sum = 1;
  for (const value of values) {
    const top = sum >>> 25;
    sum = ((sum & 0x1ffffff) << 5) ^ value;
    for (const [i, part] of [
      0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3,
    ].entries())
      if ((top >> i) & 1) sum ^= part;
  }
  return sum === 1;
}

const WIREGUARD_KEY = /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/; // 32 bytes

function validWireguard(secret) {
  const key = unescape(secret);
  return WIREGUARD_KEY.test(key) && !isExampleKey(key);
}

/** `wg genkey` clears and sets fixed bits (Curve25519). A preshared key is random and has none. */
function verifyWireguard(secret, _ctx, _end, match) {
  if (/^pre/i.test(match[1])) return true;
  const b = Buffer.from(unescape(secret), 'base64');
  return (b[0] & 7) === 0 && (b[31] & 0xc0) === 0x40;
}

function validGcp(_secret, ctx) {
  return serviceAccountNearby(ctx);
}

const LOWER = { critical: 'high', high: 'medium', medium: 'low', low: 'low' };

/** One step down: the severity of a finding whose checksum does not verify. */
export function lowerSeverity(severity) {
  return LOWER[severity];
}

export const COMMON_REVOKE =
  'Removing a secret from the code or from git history does not make it safe: a leaked value stays valid until it is revoked at the provider.';

/**
 * Rule fields: id, title, severity (critical|high|medium|low), priority (the higher wins when two matches overlap),
 * keywords (cheap lower-case pre-filter), regex (flags `dg`; `group` is the capture group that is the secret),
 * validate (shape / context: a match that fails is dropped), verify (checksum: a match that fails is reported one severity lower and marked unverified, because the algorithm is not confirmed against issued tokens), revoke (what to do, rule specific). Nothing of a match is ever shown.
 */
export const RULES = [
  {
    id: 'github-token',
    title: 'GitHub token',
    severity: 'critical',
    priority: 10,
    keywords: ['gh'],
    regex: /(?<![A-Za-z0-9])(gh[pousr]_[A-Za-z0-9]{36})(?![A-Za-z0-9])/dg,
    group: 1,
    verify: validPrefixed36,
    revoke: [
      'Revoke it: GitHub Settings > Developer settings > Personal access tokens (or the OAuth app / GitHub App that issued it).',
      'Check the audit log (Settings > Security log, or the organization audit log) for use of the token since it was committed.',
    ],
  },
  {
    id: 'github-fine-grained-pat',
    title: 'GitHub fine-grained personal access token',
    severity: 'high',
    priority: 10,
    keywords: ['github_pat_'],
    regex:
      /(?<![A-Za-z0-9])(github_pat_[A-Za-z0-9]{22}_[A-Za-z0-9]{59})(?![A-Za-z0-9])/dg,
    group: 1,
    revoke: [
      'Revoke it: GitHub Settings > Developer settings > Personal access tokens > Fine-grained tokens > Delete.',
      'Check the audit log (Settings > Security log, or the organization audit log) for use of the token since it was committed.',
    ],
  },
  {
    id: 'npm-token',
    title: 'npm access token',
    severity: 'critical',
    priority: 10,
    keywords: ['npm_'],
    regex: /(?<![A-Za-z0-9])(npm_[A-Za-z0-9]{36})(?![A-Za-z0-9])/dg,
    group: 1,
    verify: validPrefixed36,
    revoke: [
      'Revoke it: run `npm token list`, then `npm token revoke <id>` (or npmjs.com > Access Tokens > Delete).',
      'Check the publish history of every package the token could write (npm view <pkg> time) and deprecate or unpublish anything you did not publish.',
    ],
  },
  {
    id: 'ceviora-project-token',
    title: 'Ceviora project token',
    severity: 'high',
    priority: 10,
    keywords: ['cvr_'],
    regex:
      /(?<![A-Za-z0-9])(cvr_[0-9a-f]{16}_[A-Za-z0-9_-]{43}[0-9A-Za-z]{6})(?![A-Za-z0-9_-])/dg,
    group: 1,
    validate: validCeviora,
    checksummed: true,
    revoke: [
      'Revoke it: Ceviora admin screen > the project > Tokens > Revoke, then issue a new token for CI.',
      'Update the CI secret that holds it.',
    ],
  },
  {
    id: 'slack-token',
    title: 'Slack token',
    severity: 'high',
    priority: 10,
    keywords: ['xox', 'xapp'],
    regex:
      /(?<![A-Za-z0-9])((?:xox[baprs]|xoxe\.xox[bp]|xoxe|xapp)-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)+)(?![A-Za-z0-9-])/dg,
    group: 1,
    validate: secret => secret.length >= 24 && /\d/.test(secret),
    revoke: [
      'Revoke it: api.slack.com/apps > the app > OAuth & Permissions > Revoke Tokens (or call auth.revoke), then reinstall the app.',
      'Check the workspace access logs for use of the token.',
    ],
  },
  {
    id: 'slack-webhook',
    title: 'Slack incoming webhook URL',
    severity: 'high',
    priority: 10,
    keywords: ['hooks.slack.com'],
    regex:
      /https:\/\/hooks\.slack\.com\/(?:services|workflows|triggers)\/([A-Za-z0-9/_-]{20,})/dg,
    group: 1,
    revoke: [
      'Revoke it: api.slack.com/apps > the app > Incoming Webhooks > remove the webhook URL, then add a new one.',
      'Look in the channel for messages you did not send.',
    ],
  },
  {
    id: 'aws-access-key-id',
    title: 'AWS access key id',
    severity: 'high',
    priority: 10,
    keywords: ['akia', 'asia'],
    regex: new RegExp(AWS_KEY_ID.source, 'dg'),
    group: 0,
    revoke: [
      'Disable it: IAM > Users > Security credentials > Make inactive (aws iam update-access-key --status Inactive), then delete it and issue a new one.',
      'Review CloudTrail for calls made with the key id since it was committed. An ASIA key is temporary: also revoke the sessions of the role.',
    ],
  },
  {
    id: 'aws-secret-access-key',
    title: 'AWS secret access key (next to an access key id)',
    severity: 'critical',
    priority: 8,
    keywords: [],
    regex: /(?<![A-Za-z0-9/+])([A-Za-z0-9/+]{40})(?![A-Za-z0-9/+=])/dg,
    group: 1,
    validate: validAwsSecret,
    revoke: [
      'Disable the key pair: IAM > Users > Security credentials > Make inactive (aws iam update-access-key --status Inactive), then delete it and issue a new one.',
      'Review CloudTrail for calls made with the key since it was committed.',
    ],
  },
  {
    id: 'private-key',
    title: 'Private key block',
    severity: 'critical',
    priority: 10,
    keywords: KEY_WORDS,
    regex: KEY_START,
    group: 0,
    // the span runs from the header to the matching -----END ... ----- or the end of the line: a one-line key has its
    // body in the line, and nothing of it may reach a fingerprint
    extend: keyEnd,
    // the rest of the line belongs to the key: its body is there, and so is its end
    inLine: (line, end, start) =>
      bodyInLine(line, end, start) && isClosed(line, end, start),
    validate: (secret, ctx, _match, end) =>
      keyState(secret, ctx, end) !== 'none',
    verify: (secret, ctx, end) => keyState(secret, ctx, end) === 'body',
    revoke: [
      'Treat the key pair as compromised: generate a new pair and replace the public half everywhere it is trusted (authorized_keys, deploy keys, TLS certificate, signing key).',
      'For a TLS key, revoke the certificate at the CA. For an SSH or signing key, check the logs of the systems it could access.',
    ],
  },
  {
    id: 'private-key-store',
    title: 'Key store with a private key (PKCS#12, JKS)',
    severity: 'critical',
    priority: 10,
    keywords: ['mi', '/u3+7q', 'zs7ozg'],
    regex: ENCODED_KEY,
    group: 0,
    validate: (secret, ctx, _match, end) =>
      encodedKey(secret, ctx, end) === 'store',
    verify: () => true,
    revoke: [
      'Treat every private key in the store as compromised, whatever its password: generate new pairs, and replace the public half (certificate, signing key) everywhere it is trusted.',
      'Change the password of the store, and every other place where the same password is used.',
    ],
  },
  {
    id: 'private-jwk',
    title: 'Private key as a JSON Web Key (JWK)',
    severity: 'critical',
    priority: 10,
    keywords: ['d"', "d'", 'd:', 'd ', 'd\t', 'd\\', 'd%2', 'd%3', 'd&'],
    regex: new RegExp(
      `(?:(?<![A-Za-z0-9_$.-])|${AFTER_ESCAPE})d${QUOTE}?\\s*${COLON}\\s*${QUOTE}?([A-Za-z0-9_-]{43,1400})(?![A-Za-z0-9_-])`,
      'dg'
    ),
    group: 1,
    validate: validJwk,
    verify: () => true, // judged in validate()
    revoke: [
      'Take the key out of the key set of the issuer, generate a new one, and end the sessions and tokens that were signed with it.',
      'Check the logs of the services that accept the key for tokens you did not issue.',
    ],
  },
  {
    id: 'age-secret-key',
    title: 'age secret key',
    severity: 'critical',
    priority: 10,
    keywords: ['age-secret-key-'],
    regex: new RegExp(
      `(?:(?<![A-Za-z0-9])|${AFTER_ESCAPE})(AGE-SECRET-KEY-(?:PQ-)?1[QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L]{58})(?![A-Za-z0-9])`,
      'dg'
    ),
    group: 1,
    verify: validBech32,
    revoke: [
      'Generate a new key (age-keygen), encrypt the files again for it, and stop using the old recipient.',
      'Everything that was encrypted for the old key can be read by whoever has it: rotate the secrets in those files too.',
    ],
  },
  {
    id: 'wireguard-key',
    title: 'WireGuard key (or another private key of 32 bytes in base64)',
    severity: 'critical',
    priority: 10,
    keywords: [
      'privatekey',
      'private_key',
      'presharedkey',
      'preshared_key',
      'pre_shared_key',
    ],
    regex: new RegExp(
      `(?:(?<![A-Za-z0-9])|${AFTER_ESCAPE})(Private_?Key|Pre_?shared_?Key)${QUOTE}?\\s*(?:[=:]|\\\\{1,8}u003d)\\s*${QUOTE}?((?:[A-Za-z0-9+/]|\\\\{1,8}(?:/|u002[bf])){43}(?:=|\\\\{1,8}u003d))(?![A-Za-z0-9+/=])`,
      'dgi'
    ),
    group: 2,
    validate: validWireguard,
    verify: verifyWireguard,
    revoke: [
      'Generate a new key (wg genkey, wg genpsk), and replace the public key or the preshared key at every peer.',
      'Until the peers have dropped the old key, whoever has it can connect as this machine.',
      'If it is a key of something else, replace it in the system that uses it.',
    ],
  },
  {
    id: 'gcp-service-account-key',
    title: 'Google Cloud service account key (JSON)',
    severity: 'critical',
    priority: 20,
    keywords: ['"private_key"'],
    regex:
      /"private_key"\s*:\s*"(-----BEGIN [A-Z ]*PRIVATE KEY-----(?:\\n|\s)*[A-Za-z0-9+/=]{40,}[^"]*)/dg,
    group: 1,
    validate: validGcp,
    verify: () => true, // judged in validate()
    revoke: [
      'Delete the key: IAM > Service Accounts > the account > Keys > Delete (gcloud iam service-accounts keys delete), then issue a new one only if it is still needed.',
      'Review Cloud Audit Logs for the service account since the key was committed.',
    ],
  },
  {
    id: 'stripe-live-key',
    title: 'Stripe live secret key',
    severity: 'critical',
    priority: 10,
    keywords: ['_live_'],
    regex:
      /(?<![A-Za-z0-9])((?:sk|rk)_live_[A-Za-z0-9]{24,99})(?![A-Za-z0-9])/dg,
    group: 1,
    revoke: [
      'Roll it: Stripe Dashboard > Developers > API keys > Roll key (expire the old key immediately).',
      'Review the Dashboard logs and recent charges, refunds and payouts for activity you did not make.',
    ],
  },
  {
    id: 'jwt',
    title: 'JSON Web Token',
    severity: 'medium',
    priority: 5,
    keywords: ['eyj'],
    regex:
      /(?<![A-Za-z0-9_-])(eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{20,})(?![A-Za-z0-9_-])/dg,
    group: 1,
    validate: validJwt,
    revoke: [
      'Revoke the session or token at the service that issued it (log out all sessions; rotate the signing key if the token is long-lived).',
      'If it is a service credential, issue a new one and check the issuer logs for use of the old one.',
    ],
  },
  {
    id: 'high-entropy-string',
    title: 'High-entropy string assigned to a variable',
    severity: 'medium',
    priority: 1,
    optIn: true,
    keywords: [],
    regex:
      /([A-Za-z_][\w.-]{0,63})["']?\s*(?::=|=>|[:=])\s*(["'`]?)([A-Za-z0-9+/=_.~-]{20,200})\2(?![A-Za-z0-9+/=_.~-])/dg,
    group: 3,
    validate: validEntropy,
    revoke: [
      'Find out what the value is. If it is a credential, revoke it at the service that issued it and issue a new one.',
      'If it is not a secret, suppress it with `ceviora-credentials-ignore` on the line or add the fingerprint to .ceviora-credentials-ignore.',
    ],
  },
];

/** Forms of a key that are found in another way than the rule they belong to (`of`). */
export const MORE_FORMS = [
  {
    of: 'private-key', // DER in base64, without a header
    keywords: ['m'],
    regex: ENCODED_KEY,
    group: 0,
    validate: (secret, ctx, _match, end) =>
      encodedKey(secret, ctx, end) === 'key',
    verify: () => true,
  },
];

/** The rules that also look into base64 that encodes a text (a Kubernetes Secret). */
export const KEY_RULES = new Set([
  'private-key',
  'private-jwk',
  'age-secret-key',
  'wireguard-key',
]);

/** Is `text`, all that a file holds, what `wg genkey` prints? The name tells it from a public key, which looks alike. */
export const isWireguardFile = (text, path) =>
  validWireguard(text) &&
  verifyWireguard(text, null, 0, ['', '']) &&
  !/pub[^/]*$/i.test(path);
