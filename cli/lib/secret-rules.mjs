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
// A line can still be suppressed on purpose with `ceviora-credentials-ignore` (see secret-scan.mjs).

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
const WORD =
  /example|sample|dummy|placeholder|change-?me|redacted|fake|your[-_ ]?(?:token|key|secret|api|password)|your[-_]|replace[-_]?me|insert|todo|fixme/i;
const TEMPLATE = /<[^>]*>|\$\{|\{\{|%[A-Za-z_]+%|x{4,}|\*{3,}|\.{3,}/i;
const SEQUENCE = /0123456789|1234567890|abcdefghij/i;

/** Why `secret` looks like an example rather than a credential, or null. `before` / `after` are the text around it. */
export function placeholderReason(secret, before = '', after = '') {
  if (WORD.test(secret)) return 'example word';
  if (TEMPLATE.test(secret)) return 'template or filler';
  if (before.endsWith('<') && after.startsWith('>')) return 'angle brackets';
  if (before.endsWith('${') || before.endsWith('{{')) return 'template';
  if (/(.)\1{7,}/.test(secret)) return 'repeated character';
  if (SEQUENCE.test(secret)) return 'sequence';
  if (secret.length >= 16 && new Set(secret.toLowerCase()).size < 6)
    return 'low variety';
  return null;
}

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

// Looks `lines` lines around `ctx.index` (inclusive) for a match of `regex` that is not itself an example.
function nearby(ctx, regex, lines) {
  const from = Math.max(0, ctx.index - lines);
  const to = Math.min(ctx.lines.length - 1, ctx.index + lines);
  for (let i = from; i <= to; i++) {
    for (const m of ctx.lines[i].matchAll(regex))
      if (!placeholderReason(m[0])) return true;
  }
  return false;
}

function validAwsSecret(secret, ctx) {
  if (!(/[A-Z]/.test(secret) && /[a-z]/.test(secret) && /\d/.test(secret)))
    return false;
  return nearby(ctx, AWS_KEY_ID, 3);
}

// `\\n` and deeper: a key in JSON that is itself a string in JSON
const PEM_LEAD = /^(?:\\+[nrt]|[\s"'`+,;()[\]])*/;
const PEM_BODY = /^(?:\\+[nrt]|[\s"'`+,;()[\]])*([A-Za-z0-9+/=]{32,})/;
const PEM_LINE = 70; // the longest line of a key that ssh-keygen (70) and OpenSSL (64) write

// How every OpenSSH key without a passphrase begins ("openssh-key-v1", cipher "none", kdf "none", one key). It holds a
// long run of "A" and nothing of the key.
const OPENSSH_START = 'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAAB';
const OPENSSH_MAGIC = 24; // the first characters of it, which the keys with a passphrase share

/**
 * Is the body of a key an example? `behind` is the text that follows it, on its line or on the next one. Only the first
 * line of the body is judged: in a longer random text "fake" or "xxxx" can stand by chance.
 */
function isExampleBody(body, behind) {
  const first = body.slice(0, PEM_LINE);
  let same = 0;
  while (same < OPENSSH_START.length && first[same] === OPENSSH_START[same])
    same++;
  if (same < OPENSSH_MAGIC) return placeholderReason(first) !== null;
  // the first line, then dots: documentation (that line names the type of the key and holds nothing of it)
  if (body.length <= PEM_LINE && /^(?:\.{3}|\u2026)/.test(behind)) return true;
  return placeholderReason(first.slice(same)) !== null;
}

/** From a match of the header to the end of the block on this line (-----END ... -----) or to the end of the line. */
function extendPem(line, end) {
  const close = /-----END [A-Z ]*-----/g;
  close.lastIndex = end;
  const m = close.exec(line);
  return m ? m.index + m[0].length : line.length;
}

/**
 * What follows a private key header that ends at `end` in its line:
 *   'body'  a base64 body, on the same line (JSON-escaped \n), or on the next lines, also inside quotes, after `+` or `,`
 *   'bare'  nothing recognisable, but nothing that says "example" either (a header at the end of the line whose body
 *           the scan cannot see): reported, as unverified, because missing a real key is worse than one more finding
 *   'none'  documentation: `...`, a placeholder body, or the header quoted in a sentence
 */
function pemState(ctx, end) {
  const rest = ctx.lines[ctx.index].slice(end);
  let at = ctx.index;
  let m = PEM_BODY.exec(rest);
  let bare = rest.replace(PEM_LEAD, '') === '';
  while (!m && at < ctx.index + 4 && at + 1 < ctx.lines.length) {
    at++;
    const next = ctx.lines[at].trim();
    if (next === '' || /^["'`]?[A-Za-z-]+:/.test(next)) continue; // blank, or a Proc-Type / DEK-Info header
    m = PEM_BODY.exec(next);
    if (!m && /\.{3}|<|x{4,}/i.test(next)) bare = false; // `...`, <key>, xxxx: documentation
    break;
  }
  if (!m) return bare ? 'bare' : 'none';
  const behind =
    m.input.slice(m[0].length).replace(PEM_LEAD, '') ||
    (ctx.lines[at + 1] ?? '').replace(PEM_LEAD, '');
  return isExampleBody(m[1], behind) ? 'none' : 'body';
}

function validGcp(_secret, ctx) {
  return nearby(ctx, /"type"\s*:\s*"service_account"/g, 40);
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
    keywords: ['private key'],
    regex: /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY(?: BLOCK)?-----/dg,
    group: 0,
    // the span runs from the header to the matching -----END ... ----- or the end of the line: a one-line key has its
    // body in the line, and nothing of it may reach a fingerprint
    extend: extendPem,
    validate: (_secret, ctx, _match, end) => pemState(ctx, end) !== 'none',
    verify: (_secret, ctx, end) => pemState(ctx, end) === 'body',
    revoke: [
      'Treat the key pair as compromised: generate a new pair and replace the public half everywhere it is trusted (authorized_keys, deploy keys, TLS certificate, signing key).',
      'For a TLS key, revoke the certificate at the CA. For an SSH or signing key, check the logs of the systems it could access.',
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
