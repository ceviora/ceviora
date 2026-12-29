import { describe, expect, it } from 'vitest';
import { mayInvite } from '@/app/lib/teams/may-invite';

type Role = 'OWNER' | 'ADMIN' | 'MEMBER' | 'VIEWER';
const ROLES: Role[] = ['OWNER', 'ADMIN', 'MEMBER', 'VIEWER'];

describe('mayInvite', () => {
  it.each(ROLES)('an OWNER may invite for %s', role => {
    expect(
      mayInvite({ globalRole: 'USER', membershipRole: 'OWNER' }, role)
    ).toBe(true);
  });

  it.each([
    ['ADMIN', true],
    ['MEMBER', true],
    ['VIEWER', true],
    ['OWNER', false],
  ] as const)('an ADMIN inviting for %s: %s', (role, allowed) => {
    expect(
      mayInvite({ globalRole: 'USER', membershipRole: 'ADMIN' }, role)
    ).toBe(allowed);
  });

  it.each(['MEMBER', 'VIEWER', null] as const)(
    'a %s of the team (or a non-member) may not invite',
    membershipRole => {
      for (const role of ROLES)
        expect(mayInvite({ globalRole: 'USER', membershipRole }, role)).toBe(
          false
        );
    }
  );

  it('a SUPER_ADMIN may invite for every role, member or not', () => {
    for (const membershipRole of [...ROLES, null] as const)
      for (const role of ROLES)
        expect(
          mayInvite({ globalRole: 'SUPER_ADMIN', membershipRole }, role)
        ).toBe(true);
  });

  it('a global ADMIN is not a team admin', () => {
    expect(
      mayInvite({ globalRole: 'ADMIN', membershipRole: null }, 'MEMBER')
    ).toBe(false);
  });
});
