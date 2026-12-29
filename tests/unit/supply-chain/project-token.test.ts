import { describe, expect, it } from 'vitest';
import {
  bearerToken,
  checkProjectToken,
  generateProjectToken,
  hashProjectToken,
  parseProjectToken,
  type StoredProjectToken,
} from '@/app/api/_lib/auth/project-token';
import { redactString } from '@/app/lib/monitoring/log-redaction';

const now = new Date('2026-11-12T00:00:00Z');

function stored(
  token: string,
  over: Partial<StoredProjectToken> = {}
): StoredProjectToken {
  return {
    id: 'tok-1',
    tokenHash: hashProjectToken(token),
    scopes: ['check:submit'],
    expiresAt: new Date('2027-01-01T00:00:00Z'),
    revokedAt: null,
    project: {
      id: 'proj-1',
      deletedAt: null,
      team: { id: 'team-1', isActive: true, deletedAt: null },
    },
    ...over,
  };
}

describe('project tokens', () => {
  it('generates tokens in the fixed shape whose checksum verifies, and stores only the hash', () => {
    const { token, prefix, tokenHash } = generateProjectToken();

    expect(token).toMatch(/^cvr_[0-9a-f]{16}_[A-Za-z0-9_-]{43}[0-9A-Za-z]{6}$/);
    expect(parseProjectToken(token)).toEqual({ prefix });
    expect(tokenHash).toBe(hashProjectToken(token));
    expect(tokenHash).not.toContain(token.slice(21, 40));
  });

  it('rejects a token with one character changed without any lookup (checksum)', () => {
    const { token } = generateProjectToken();
    const i = 30;
    const changed =
      token.slice(0, i) + (token[i] === 'A' ? 'B' : 'A') + token.slice(i + 1);

    expect(parseProjectToken(changed)).toBeNull();
    expect(parseProjectToken('cvr_short')).toBeNull();
    expect(parseProjectToken(`${token}x`)).toBeNull();
  });

  it('accepts a valid token for its project', () => {
    const { token } = generateProjectToken();

    expect(checkProjectToken(token, stored(token), now)).toEqual({
      ok: true,
      projectId: 'proj-1',
      tokenId: 'tok-1',
    });
  });

  it.each([
    ['unknown prefix', (t: string) => null],
    [
      'another token with the same prefix',
      (t: string) => stored(generateProjectToken().token),
    ],
    [
      'revoked',
      (t: string) => stored(t, { revokedAt: new Date('2026-11-01') }),
    ],
    ['expired', (t: string) => stored(t, { expiresAt: now })],
    ['without the scope', (t: string) => stored(t, { scopes: [] })],
    [
      'of a deleted project',
      (t: string) =>
        stored(t, {
          project: {
            id: 'p',
            deletedAt: now,
            team: { id: 't', isActive: true, deletedAt: null },
          },
        }),
    ],
    [
      'of an inactive team',
      (t: string) =>
        stored(t, {
          project: {
            id: 'p',
            deletedAt: null,
            team: { id: 't', isActive: false, deletedAt: null },
          },
        }),
    ],
    [
      'of a deleted team',
      (t: string) =>
        stored(t, {
          project: {
            id: 'p',
            deletedAt: null,
            team: { id: 't', isActive: true, deletedAt: now },
          },
        }),
    ],
  ])('rejects a token %s', (_label, row) => {
    const { token } = generateProjectToken();

    expect(checkProjectToken(token, row(token), now).ok).toBe(false);
  });

  it('reads only a bearer value', () => {
    expect(bearerToken('Bearer abc')).toBe('abc');
    expect(bearerToken('Basic abc')).toBeNull();
    expect(bearerToken(null)).toBeNull();
  });

  it('is masked in logs, keeping the prefix', () => {
    const { token, prefix } = generateProjectToken();
    const masked = redactString(`rejected token ${token} from CI`);

    expect(masked).not.toContain(token);
    expect(masked).toContain(`cvr_${prefix}_`);
  });

  it.each(['MY_TOKEN_', 'a', 'x-', '"', '='])(
    'is masked after %j too',
    before => {
      const { token } = generateProjectToken();
      const secret = token.slice(token.lastIndexOf('_', 30) + 1);

      expect(redactString(`${before}${token}`)).not.toContain(secret);
    }
  );
});
