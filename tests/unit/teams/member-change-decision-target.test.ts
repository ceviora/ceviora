/** A decision to go on carries the member it was decided on; a refusal carries none */
import { describe, expect, it } from 'vitest';
import {
  decideMemberChange,
  type MemberChangeFacts,
} from '@/app/lib/teams/member-change';

const facts = (over: Partial<MemberChangeFacts> = {}): MemberChangeFacts => ({
  actorId: 'actor',
  isSuperAdmin: false,
  caller: { role: 'OWNER' },
  target: { userId: 'someone', role: 'MEMBER' },
  ...over,
});

describe('decideMemberChange: the target it goes on with', () => {
  it('a role change goes on with the checked member', () => {
    const d = decideMemberChange(facts(), { kind: 'role', role: 'ADMIN' });
    expect('refusal' in d).toBe(false);
    if (!('refusal' in d))
      expect(d.target).toEqual({ userId: 'someone', role: 'MEMBER' });
  });

  it('a removal goes on with the checked member, oneself included', () => {
    const self = facts({
      caller: { role: 'MEMBER' },
      target: { userId: 'actor', role: 'MEMBER' },
    });
    const d = decideMemberChange(self, { kind: 'remove' });
    expect('refusal' in d).toBe(false);
    if (!('refusal' in d)) {
      expect(d.target).toEqual({ userId: 'actor', role: 'MEMBER' });
      expect(d.selfRemoval).toBe(true);
    }
  });

  it.each([[{ kind: 'role', role: 'ADMIN' }], [{ kind: 'remove' }]] as const)(
    'no member: %j is refused and carries no target',
    change => {
      const d = decideMemberChange(facts({ target: null }), change);
      expect(d).toEqual({ refusal: { status: 'not-found' } });
      expect('target' in d).toBe(false);
    }
  );
});
