/**
 * Project tokens: the CI credential of the supply-chain check (ADR-0023 §4).
 *
 * Format: `cvr_<prefix>_<secret><checksum>`
 * - prefix: 16 hex characters, stored in clear to find the row (not secret).
 * - secret: 43 base64url characters (32 random bytes).
 * - checksum: 6 base62 characters of CRC-32 over `cvr_<prefix>_<secret>`. A typo or a random string is rejected
 *   without a database read, and secret scanners can recognise a real token by the fixed shape plus a valid checksum.
 *
 * Only the SHA-256 of the whole token is stored. Accepted only by /api/ci/** and never mixed with user JWTs: user
 * routes do not read it, and the CI routes do not read cookies or JWTs.
 */
import { createHash, randomBytes } from 'node:crypto';
import { safeEqual } from './safe-equal';

export const PROJECT_TOKEN_SCOPE_CHECK = 'check:submit';
export const PROJECT_TOKEN_SCOPES = [PROJECT_TOKEN_SCOPE_CHECK] as const;
export const PROJECT_TOKEN_MAX_LIFETIME_MS = 365 * 24 * 60 * 60 * 1000;
export const PROJECT_TOKEN_MAX_ACTIVE = 2;

const SHAPE = /^cvr_([0-9a-f]{16})_([A-Za-z0-9_-]{43})([0-9A-Za-z]{6})$/;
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

function crc32(text: string): number {
  let crc = 0xffffffff;
  for (const byte of Buffer.from(text))
    crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function checksum(body: string): string {
  let value = crc32(body);
  let out = '';
  for (let i = 0; i < 6; i++) {
    out = BASE62[value % 62] + out;
    value = Math.floor(value / 62);
  }
  return out;
}

export function hashProjectToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export interface NewProjectToken {
  /** Shown to the user once, never stored. */
  token: string;
  prefix: string;
  tokenHash: string;
}

export function generateProjectToken(): NewProjectToken {
  const prefix = randomBytes(8).toString('hex');
  const secret = randomBytes(32).toString('base64url');
  const body = `cvr_${prefix}_${secret}`;
  const token = `${body}${checksum(body)}`;
  return { token, prefix, tokenHash: hashProjectToken(token) };
}

/** The prefix of a well-formed token with a valid checksum, or null. Nothing is looked up for anything else. */
export function parseProjectToken(token: string): { prefix: string } | null {
  const match = SHAPE.exec(token);
  if (!match) return null;
  const body = `cvr_${match[1]}_${match[2]}`;
  if (checksum(body) !== match[3]) return null;
  return { prefix: match[1]! };
}

export interface StoredProjectToken {
  id: string;
  tokenHash: string;
  scopes: string[];
  expiresAt: Date;
  revokedAt: Date | null;
  project: {
    id: string;
    deletedAt: Date | null;
    team: { id: string; isActive: boolean; deletedAt: Date | null };
  };
}

export type TokenCheck =
  | { ok: true; projectId: string; tokenId: string }
  | { ok: false; reason: string };

/**
 * Every condition must hold (ADR-0023 §4); the reason is for the server log only, the client always gets the same 401.
 */
export function checkProjectToken(
  presented: string,
  stored: StoredProjectToken | null,
  now: Date,
  scope: string = PROJECT_TOKEN_SCOPE_CHECK
): TokenCheck {
  if (!stored) return { ok: false, reason: 'unknown prefix' };
  if (!safeEqual(hashProjectToken(presented), stored.tokenHash))
    return { ok: false, reason: 'hash mismatch' };
  if (stored.revokedAt) return { ok: false, reason: 'revoked' };
  if (stored.expiresAt.getTime() <= now.getTime())
    return { ok: false, reason: 'expired' };
  if (!stored.scopes.includes(scope)) return { ok: false, reason: 'scope' };
  if (stored.project.deletedAt) return { ok: false, reason: 'project deleted' };
  // Not isLiveTeam: at this authentication boundary a team whose isActive did not come back is refused (fail-closed),
  // while isLiveTeam reads a missing value as live for the invitation paths (TPA-7)
  if (!stored.project.team.isActive || stored.project.team.deletedAt)
    return { ok: false, reason: 'team inactive' };
  return { ok: true, projectId: stored.project.id, tokenId: stored.id };
}

/** The bearer value of the Authorization header, or null. */
export function bearerToken(header: string | null): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match ? match[1]! : null;
}
