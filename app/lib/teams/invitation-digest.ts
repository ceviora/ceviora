/**
 * The bearer token of a team invitation. The link in the email carries the token; the database keeps only its SHA-256
 * (a copy of the table, a backup or a read-only SQL injection then yields no usable link). The stored value is
 * `sha256:<hex>`: the prefix tells a hash from a not yet converted token, so the conversion can run more than once.
 */
import crypto from 'crypto';
import type { Prisma } from '@/lib/generated/prisma/client';

export const INVITATION_TOKEN_PREFIX = 'sha256:';

/** A new token: the raw one goes into the email only, the hash into the database. */
export function newInvitationToken(): { token: string; stored: string } {
  const token = crypto.randomBytes(32).toString('hex');
  return { token, stored: hashInvitationToken(token) };
}

/** What the database holds for a token (the lookup key of an invitation). */
export function hashInvitationToken(token: string): string {
  return (
    INVITATION_TOKEN_PREFIX +
    crypto.createHash('sha256').update(token, 'utf8').digest('hex')
  );
}

/**
 * Converts every invitation that still holds a raw token (a link already sent stays valid: the same token now matches
 * through its hash) in one UPDATE. Idempotent: rows that already hold a hash are not touched. Returns the row count.
 */
export async function hashStoredInvitationTokens(
  db: Pick<Prisma.TransactionClient, '$executeRaw'>
): Promise<number> {
  return db.$executeRaw`UPDATE team_invitations
    SET token = ${INVITATION_TOKEN_PREFIX} || encode(sha256(convert_to(token, 'UTF8')), 'hex')
    WHERE token NOT LIKE ${INVITATION_TOKEN_PREFIX + '%'}`;
}
