import {
  createHash,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  type KeyObject,
} from 'node:crypto';
import { readFileSync } from 'node:fs';
import jwt from 'jsonwebtoken';
import { jwtSecretProblem } from '@/app/lib/auth/jwt-key-policy';

/**
 * Signing and verification keys of Ceviora's JWTs (access / refresh / websocket). ADR: docs/adr/0022-jwt-rs256-signing.md.
 *
 * - RS256 when an RSA private key is configured (JWT_PRIVATE_KEY_FILE, else JWT_PRIVATE_KEY as PEM): every new token is
 *   signed with it, with `kid` (the RFC 7638 thumbprint of its public key, or JWT_KEY_ID) in the header.
 * - Verification accepts RS256 tokens whose `kid` is the current key or a retired key listed in JWT_PREVIOUS_JWKS_FILE
 *   (a JWKS of public keys), so a key can be rotated without logging everyone out.
 * - HS256 is accepted (and used for signing when no private key is configured) while JWT_SECRET is set: that keeps the
 *   sessions issued before the switch valid. Unset JWT_SECRET once they have expired to end the migration.
 * - Each algorithm is verified only with its own kind of key (RS256: an RSA public KeyObject; HS256: the secret), so a
 *   token cannot pick its algorithm to make the server use the public key as an HMAC secret.
 *
 * Nothing is read at import time (`next build` imports the routes): keys load on first use and are cached per
 * configuration. A configured key that cannot be loaded is an error, never a silent fallback to HS256 (fail-closed).
 */

export const MIN_RSA_MODULUS_BITS = 2048;

/** The public members of an exported RSA JWK (typed here: the server tsconfig has no DOM lib, and jsonwebtoken is untyped in the full check). */
type RsaPublicJwk = { n?: string; e?: string };

export interface RsaVerificationKey {
  kid: string;
  key: KeyObject;
}

interface KeyMaterial {
  /** The RS256 signing key, or null when none is configured. */
  signing: { kid: string; key: KeyObject } | null;
  /** RS256 verification keys by kid (the current key first). */
  verification: Map<string, KeyObject>;
  /** Why the configured RSA keys could not be loaded, or null. */
  problem: string | null;
}

let cache: { signature: string; material: KeyMaterial } | null = null;

function configSignature(): string {
  return JSON.stringify([
    process.env['JWT_PRIVATE_KEY_FILE'] ?? '',
    process.env['JWT_PRIVATE_KEY'] ?? '',
    process.env['JWT_KEY_ID'] ?? '',
    process.env['JWT_PREVIOUS_JWKS_FILE'] ?? '',
  ]);
}

/** RFC 7638 thumbprint (SHA-256, base64url) of an RSA public key. */
export function rsaThumbprint(publicKey: KeyObject): string {
  const jwk = publicKey.export({ format: 'jwk' }) as RsaPublicJwk;
  const canonical = JSON.stringify({ e: jwk.e, kty: 'RSA', n: jwk.n });
  return createHash('sha256').update(canonical).digest('base64url');
}

function rsaKeyProblem(key: KeyObject, label: string): string | null {
  if (key.asymmetricKeyType !== 'rsa') return `${label} is not an RSA key`;
  const bits = key.asymmetricKeyDetails?.modulusLength ?? 0;
  if (bits < MIN_RSA_MODULUS_BITS)
    return `${label} must be at least ${MIN_RSA_MODULUS_BITS} bits`;
  return null;
}

function readPrivateKeyPem(): string | null {
  const file = (process.env['JWT_PRIVATE_KEY_FILE'] ?? '').trim();
  if (file) return readFileSync(file, 'utf8');
  const inline = (process.env['JWT_PRIVATE_KEY'] ?? '').trim();
  // A PEM in a single-line env value usually carries literal "\n"
  return inline ? inline.replace(/\\n/g, '\n') : null;
}

function loadMaterial(): KeyMaterial {
  const verification = new Map<string, KeyObject>();
  let signing: KeyMaterial['signing'] = null;

  let pem: string | null;
  try {
    pem = readPrivateKeyPem();
  } catch {
    return {
      signing: null,
      verification,
      problem: 'JWT_PRIVATE_KEY_FILE cannot be read',
    };
  }
  if (pem) {
    let privateKey: KeyObject;
    try {
      privateKey = createPrivateKey(pem);
    } catch {
      return {
        signing: null,
        verification,
        problem: 'JWT private key is not a valid PEM private key',
      };
    }
    const problem = rsaKeyProblem(privateKey, 'JWT private key');
    if (problem) return { signing: null, verification, problem };
    const publicKey = createPublicKey(privateKey);
    const kid =
      (process.env['JWT_KEY_ID'] ?? '').trim() || rsaThumbprint(publicKey);
    signing = { kid, key: privateKey };
    verification.set(kid, publicKey);
  }

  const previousFile = (process.env['JWT_PREVIOUS_JWKS_FILE'] ?? '').trim();
  if (previousFile) {
    let keys: unknown;
    try {
      keys = (
        JSON.parse(readFileSync(previousFile, 'utf8')) as { keys?: unknown }
      ).keys;
    } catch {
      return {
        signing,
        verification,
        problem: 'JWT_PREVIOUS_JWKS_FILE cannot be read as a JWKS',
      };
    }
    if (!Array.isArray(keys)) {
      return {
        signing,
        verification,
        problem: 'JWT_PREVIOUS_JWKS_FILE has no "keys" array',
      };
    }
    for (const entry of keys) {
      const jwk = entry as {
        kty?: unknown;
        n?: unknown;
        e?: unknown;
        kid?: unknown;
      };
      if (
        jwk.kty !== 'RSA' ||
        typeof jwk.n !== 'string' ||
        typeof jwk.e !== 'string'
      ) {
        return {
          signing,
          verification,
          problem:
            'JWT_PREVIOUS_JWKS_FILE has a key that is not an RSA public key',
        };
      }
      let publicKey: KeyObject;
      try {
        // Only the public members: a private JWK pasted by mistake must not become a signing key
        publicKey = createPublicKey({
          key: { kty: 'RSA', n: jwk.n, e: jwk.e },
          format: 'jwk',
        });
      } catch {
        return {
          signing,
          verification,
          problem: 'JWT_PREVIOUS_JWKS_FILE has an invalid RSA key',
        };
      }
      const problem = rsaKeyProblem(
        publicKey,
        'A key in JWT_PREVIOUS_JWKS_FILE'
      );
      if (problem) return { signing, verification, problem };
      const kid =
        typeof jwk.kid === 'string' && jwk.kid
          ? jwk.kid
          : rsaThumbprint(publicKey);
      const known = verification.get(kid);
      if (known) {
        // The same kid naming two different keys (e.g. a fixed JWT_KEY_ID kept across a rotation) would make the
        // tokens of one of them fail verification: refuse the configuration instead of dropping a key silently
        if (rsaThumbprint(known) !== rsaThumbprint(publicKey)) {
          return {
            signing,
            verification,
            problem: `JWT key id "${kid}" names two different keys`,
          };
        }
        continue;
      }
      verification.set(kid, publicKey);
    }
  }

  return { signing, verification, problem: null };
}

function material(): KeyMaterial {
  const signature = configSignature();
  if (!cache || cache.signature !== signature) {
    cache = { signature, material: loadMaterial() };
  }
  return cache.material;
}

/** Test hook: forget the loaded keys (files are otherwise read once per configuration). */
export function resetJwtKeyCache(): void {
  cache = null;
}

/**
 * The configuration problem that should stop a production start, or null. An RSA key that is configured but cannot
 * be loaded is always a problem; without one, JWT_SECRET must pass the HS256 policy.
 */
export function jwtKeyConfigProblem(): string | null {
  const { signing, problem } = material();
  if (problem) return problem;
  if (signing) return null;
  const secretProblem = jwtSecretProblem(process.env['JWT_SECRET']);
  if (secretProblem) return secretProblem;
  // Refresh tokens are signed with JWT_REFRESH_SECRET when it is set: a weak one would fail every login at run time
  const refresh = process.env['JWT_REFRESH_SECRET'];
  if (refresh && jwtSecretProblem(refresh))
    return 'JWT_REFRESH_SECRET is a placeholder or shorter than 32 characters';
  return null;
}

/**
 * Warnings for a start under RS256 while HS256 is still accepted (JWT_SECRET / JWT_REFRESH_SECRET set): the
 * migration is open until both are removed (docs/adr/0022-jwt-rs256-signing.md). Empty under HS256.
 */
export function jwtMigrationWarnings(): string[] {
  if (!material().signing) return [];
  return ['JWT_SECRET', 'JWT_REFRESH_SECRET']
    .filter(name => process.env[name])
    .map(
      name =>
        `${name} is set: HS256 tokens are still accepted (remove it to end the RS256 migration)`
    );
}

/**
 * The lifetime of an access token: JWT_EXPIRES_IN, 15 minutes by default. An env value is a string, and jsonwebtoken
 * reads a string without a unit as milliseconds ("900" is 0.9 s): write "900s" or "15m".
 */
export function accessTokenExpiresIn(
  env: NodeJS.ProcessEnv = process.env
): string {
  return env['JWT_EXPIRES_IN'] ?? '15m';
}

/** The longest lifetime that does not warn (seconds): a stolen access token is usable until it expires or the user signs a session out / changes the password (`tokensValidAfter` / `passwordChangedAt`). */
const MAX_ACCESS_TOKEN_SECONDS = 60 * 60;
/** Under this many seconds the value is almost certainly a number without a unit (read as milliseconds). */
const MIN_PLAUSIBLE_ACCESS_TOKEN_SECONDS = 60;
const LIFETIME_VAR = 'JWT_EXPIRES_IN';
const UNIT_LESS_NUMBER = /^\s*\d*\.?\d+\s*$/;

/**
 * The lifetime jsonwebtoken reads from JWT_EXPIRES_IN, in seconds, measured by signing with a throwaway HS256 secret
 * (never a real key), so the value is read the way signing reads it. null when it cannot be read.
 */
function accessTokenSeconds(expiresIn: string | number): number | null {
  try {
    const token = jwt.sign({}, randomBytes(32).toString('hex'), {
      algorithm: 'HS256',
      expiresIn: expiresIn as number,
    });
    const claims = jwt.decode(token) as { iat: number; exp: number };
    return claims.exp - claims.iat;
  } catch {
    return null;
  }
}

type Lifetime = { seconds: number } | { problem: string };

/** The lifetime in seconds (computed once), or why it cannot work at all (unreadable, or not a positive lifetime). */
function readLifetime(env: NodeJS.ProcessEnv): Lifetime {
  const seconds = accessTokenSeconds(accessTokenExpiresIn(env));
  if (seconds === null)
    return { problem: `${LIFETIME_VAR} cannot be read as a token lifetime` };
  if (!(seconds > 0))
    return {
      problem: `${LIFETIME_VAR} is not a positive lifetime (${seconds} s)`,
    };
  return { seconds };
}

function lifetimeWarningsFor(
  seconds: number,
  value: string,
  requiredMs: number | null
): string[] {
  const out: string[] = [];
  const unitLess = UNIT_LESS_NUMBER.test(value);
  if (seconds < MIN_PLAUSIBLE_ACCESS_TOKEN_SECONDS) {
    out.push(
      `${LIFETIME_VAR} is ${seconds} s, under ${MIN_PLAUSIBLE_ACCESS_TOKEN_SECONDS} s` +
        (unitLess
          ? ': the value has no unit, and a number without a unit is read as milliseconds (write "900s" or "15m")'
          : '')
    );
  } else if (unitLess) {
    out.push(
      `${LIFETIME_VAR} has no unit: a number is read as milliseconds (write "900s" or "15m")`
    );
  }
  if (seconds > MAX_ACCESS_TOKEN_SECONDS) {
    out.push(
      `${LIFETIME_VAR} is ${seconds} s, longer than ${MAX_ACCESS_TOKEN_SECONDS} s: an access token cannot be revoked before it expires`
    );
  }
  // A lifetime under a minute is already reported above; the install state comparison would repeat it
  if (
    requiredMs !== null &&
    seconds >= MIN_PLAUSIBLE_ACCESS_TOKEN_SECONDS &&
    seconds * 1000 < requiredMs
  ) {
    out.push(
      `${LIFETIME_VAR} is ${seconds} s, shorter than the ${Math.round(requiredMs / 1000)} s of the GitHub install state: the return from GitHub can find the access token expired`
    );
  }
  return out;
}

/**
 * The start-up checks of the access token lifetime in one call (server.ts): `problems` are refused in production like
 * a bad secret, `warnings` are only logged. The lifetime is measured once. Never throws.
 */
export function startupLifetimeChecks(
  env: NodeJS.ProcessEnv,
  requiredMs: number | null
): { problems: string[]; warnings: string[] } {
  const lifetime = readLifetime(env);
  if ('problem' in lifetime)
    return { problems: [lifetime.problem], warnings: [] };
  return {
    problems: [],
    warnings: lifetimeWarningsFor(
      lifetime.seconds,
      accessTokenExpiresIn(env),
      requiredMs
    ),
  };
}

/**
 * Why JWT_EXPIRES_IN cannot work at all (unreadable, or not a positive lifetime), else null. The server refuses to
 * start in production on it, like a bad JWT_REFRESH_SECRET (validateEnvironment in server.ts). Never throws.
 */
export function accessTokenLifetimeProblem(
  env: NodeJS.ProcessEnv = process.env
): string | null {
  return startupLifetimeChecks(env, null).problems[0] ?? null;
}

/**
 * Warnings for an access token lifetime (ADR-0027 section 4); the start is not refused for them. A value that cannot
 * work (`accessTokenLifetimeProblem`) is returned as the only warning. Otherwise every warning that applies is
 * returned: a lifetime under 60 s (measured, not guessed from the string; a unit-less number is read as
 * milliseconds), a unit-less number of any size, a lifetime over one hour, and, when `requiredMs` is given (the
 * install state's lifetime, while the GitHub App is configured), a lifetime shorter than that (not repeated for one
 * under 60 s). Never throws.
 */
export function accessTokenLifetimeWarnings(
  requiredMs: number | null,
  env: NodeJS.ProcessEnv = process.env
): string[] {
  const { problems, warnings } = startupLifetimeChecks(env, requiredMs);
  return [...problems, ...warnings];
}

/** The algorithm new tokens are signed with. */
export function signingAlgorithm(): 'RS256' | 'HS256' {
  return material().signing ? 'RS256' : 'HS256';
}

export interface SignJwtOptions {
  expiresIn: string | number;
  issuer: string;
  audience: string;
  /** The HS256 secret to use when no RSA key is configured (refresh tokens may use JWT_REFRESH_SECRET). */
  hmacSecret: string | undefined;
}

/**
 * Sign a token with the RSA key (RS256, `kid` in the header) or, without one, with the HS256 secret. Throws when the
 * configured RSA key cannot be loaded or the secret fails the policy: never signs with a weak or built-in key.
 */
export function signJwt(payload: object, options: SignJwtOptions): string {
  const { signing, problem } = material();
  if (problem) throw new Error(problem);
  // jsonwebtoken accepts ms-style strings ('15m', '30d'); its types narrow them to a template literal type
  const common = {
    expiresIn: options.expiresIn as number,
    issuer: options.issuer,
    audience: options.audience,
  };
  if (signing) {
    return jwt.sign(payload, signing.key, {
      ...common,
      algorithm: 'RS256',
      keyid: signing.kid,
    });
  }
  const secretProblem = jwtSecretProblem(options.hmacSecret);
  if (secretProblem) throw new Error(secretProblem);
  return jwt.sign(payload, options.hmacSecret as string, {
    ...common,
    algorithm: 'HS256',
  });
}

export interface VerifyJwtOptions {
  issuer: string;
  audience: string;
  /** The HS256 secret accepted for this token kind; unset ends HS256 acceptance. */
  hmacSecret: string | undefined;
}

/**
 * Verify the signature, issuer, audience and expiry of a token. RS256 needs a `kid` that names a known key; HS256 is
 * accepted only while the given secret passes the secret policy (jwt-key-policy.ts). Any other algorithm (including `none`) is refused.
 * Throws on failure (callers map it to null).
 */
export function verifyJwt(token: string, options: VerifyJwtOptions): unknown {
  const decoded = jwt.decode(token, { complete: true });
  if (!decoded || typeof decoded !== 'object')
    throw new Error('malformed token');
  const { alg, kid } = decoded.header as { alg?: string; kid?: string };
  const common = { issuer: options.issuer, audience: options.audience };

  if (alg === 'RS256') {
    const { verification } = material();
    const key = typeof kid === 'string' ? verification.get(kid) : undefined;
    if (!key) throw new Error('unknown signing key');
    return jwt.verify(token, key, { ...common, algorithms: ['RS256'] });
  }
  if (alg === 'HS256') {
    // A placeholder / short secret is refused here too, not only at startup: the dev scripts used to write a fixed,
    // public key, and a token signed with it must not verify even when the server was started with it
    if (jwtSecretProblem(options.hmacSecret))
      throw new Error('HS256 is not accepted');
    return jwt.verify(token, options.hmacSecret as string, {
      ...common,
      algorithms: ['HS256'],
    });
  }
  throw new Error('unsupported algorithm');
}

/**
 * The public JWKS (current key first, then the retired keys still accepted). Only public members (kty, n, e) plus
 * kid / alg / use. Empty when RS256 is not configured or the configuration is broken.
 */
export function publicJwks(): { keys: Array<Record<string, string>> } {
  const { verification, problem } = material();
  if (problem) return { keys: [] };
  const keys: Array<Record<string, string>> = [];
  for (const [kid, key] of verification) {
    const jwk = key.export({ format: 'jwk' }) as RsaPublicJwk;
    keys.push({
      kty: 'RSA',
      n: jwk.n as string,
      e: jwk.e as string,
      kid,
      alg: 'RS256',
      use: 'sig',
    });
  }
  return { keys };
}
