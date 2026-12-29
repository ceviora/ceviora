/**
 * The team condition of a project token is fail-closed at runtime: a team row whose `isActive` did not come back (a
 * select that forgot the column, a raw query, a cast) refuses the token like a stopped team, instead of reading it as
 * live the way `isLiveTeam` does for the invitation paths (PR #393 TPA-7, CRO-10).
 */
import { describe, expect, it } from 'vitest';
import {
  checkProjectToken,
  generateProjectToken,
  hashProjectToken,
  type StoredProjectToken,
} from '@/app/api/_lib/auth/project-token';

const now = new Date('2026-11-12T00:00:00Z');

function storedWithTeam(
  token: string,
  team: Record<string, unknown>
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
      // The runtime shape the type forbids: the point is what the check does when the column is missing
      team: team as StoredProjectToken['project']['team'],
    },
  };
}

describe('checkProjectToken: the team condition is fail-closed', () => {
  const { token } = generateProjectToken();

  it.each([
    ['isActive missing', { id: 't', deletedAt: null }],
    ['isActive undefined', { id: 't', isActive: undefined, deletedAt: null }],
    ['isActive null', { id: 't', isActive: null, deletedAt: null }],
  ])('%s is refused as team inactive', (_label, team) => {
    expect(checkProjectToken(token, storedWithTeam(token, team), now)).toEqual({
      ok: false,
      reason: 'team inactive',
    });
  });

  it('a live team with both columns passes (the refusal above is not a refusal of every token)', () => {
    expect(
      checkProjectToken(
        token,
        storedWithTeam(token, { id: 't', isActive: true, deletedAt: null }),
        now
      )
    ).toEqual({ ok: true, projectId: 'proj-1', tokenId: 'tok-1' });
  });
});
