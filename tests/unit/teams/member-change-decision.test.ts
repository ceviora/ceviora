// @vitest-environment node
/**
 * The decision of a member change (who may do what to whom), as a table: the function takes what was read inside the
 * lock and returns a refusal or "go on" (and whether the owners that are left have to be counted).
 */
import { describe, expect, it } from 'vitest';
import {
  changeTeamMember,
  decideMemberChange,
  type MemberChange,
  type MemberChangeFacts,
} from '@/app/lib/teams/member-change';

type R = 'OWNER' | 'ADMIN' | 'MEMBER' | 'VIEWER';
const facts = (
  caller: R | null,
  target: R | null,
  over: Partial<MemberChangeFacts> = {}
): MemberChangeFacts => ({
  actorId: 'actor',
  isSuperAdmin: false,
  caller: caller ? { role: caller } : null,
  target: target ? { userId: 'someone', role: target } : null,
  ...over,
});

const outcome = (f: MemberChangeFacts, c: MemberChange) => {
  const d = decideMemberChange(f, c);
  if ('refusal' in d)
    return d.refusal.status === 'forbidden'
      ? `403 ${d.refusal.error}`
      : d.refusal.status;
  return d.needsOwnerCount ? 'count' : 'go';
};

const MANAGE = '403 Not authorized to manage team members';
const OWNERS = '403 Only owners can manage owner roles';

describe('decideMemberChange: a role change', () => {
  it.each<[string, R | null, R | null, R, string, Partial<MemberChangeFacts>?]>(
    [
      ['a MEMBER cannot change a role', 'MEMBER', 'VIEWER', 'MEMBER', MANAGE],
      ['a VIEWER cannot', 'VIEWER', 'MEMBER', 'ADMIN', MANAGE],
      ['a non-member cannot', null, 'MEMBER', 'ADMIN', MANAGE],
      ['an ADMIN changes a MEMBER', 'ADMIN', 'MEMBER', 'VIEWER', 'go'],
      ['an ADMIN cannot make an OWNER', 'ADMIN', 'MEMBER', 'OWNER', OWNERS],
      ['an ADMIN cannot demote an OWNER', 'ADMIN', 'OWNER', 'MEMBER', OWNERS],
      ['an OWNER makes an OWNER', 'OWNER', 'MEMBER', 'OWNER', 'go'],
      [
        'an OWNER demoting an OWNER counts the owners',
        'OWNER',
        'OWNER',
        'ADMIN',
        'count',
      ],
      ['an OWNER keeping an OWNER an owner', 'OWNER', 'OWNER', 'OWNER', 'go'],
      ['the target is gone', 'OWNER', null, 'ADMIN', 'not-found'],
      [
        'a SUPER_ADMIN outside the team',
        null,
        'MEMBER',
        'OWNER',
        'go',
        { isSuperAdmin: true },
      ],
      [
        'a SUPER_ADMIN demoting an OWNER counts',
        null,
        'OWNER',
        'MEMBER',
        'count',
        { isSuperAdmin: true },
      ],
    ]
  )('%s', (_n, caller, target, role, expected, over) => {
    expect(outcome(facts(caller, target, over), { kind: 'role', role })).toBe(
      expected
    );
  });
});

describe('decideMemberChange: a removal', () => {
  const NOT = '403 Not authorized to remove this member';
  const OTHER = '403 Only owners can remove other owners';
  it.each<[string, R | null, R | null, string, Partial<MemberChangeFacts>?]>([
    ['a MEMBER cannot remove another', 'MEMBER', 'VIEWER', NOT],
    ['a non-member cannot', null, 'MEMBER', NOT],
    ['an ADMIN removes a MEMBER', 'ADMIN', 'MEMBER', 'go'],
    ['an ADMIN cannot remove an OWNER', 'ADMIN', 'OWNER', OTHER],
    [
      'an OWNER removes an OWNER (owners are counted)',
      'OWNER',
      'OWNER',
      'count',
    ],
    ['the target is gone', 'OWNER', null, 'not-found'],
    [
      'a SUPER_ADMIN removes anyone',
      null,
      'OWNER',
      'count',
      { isSuperAdmin: true },
    ],
    [
      'a MEMBER leaves (oneself)',
      'MEMBER',
      'MEMBER',
      'go',
      { target: { userId: 'actor', role: 'MEMBER' } },
    ],
    [
      'an OWNER leaves (owners are counted)',
      'OWNER',
      'OWNER',
      'count',
      { target: { userId: 'actor', role: 'OWNER' } },
    ],
    ['a member who left meanwhile cannot remove others', null, 'MEMBER', NOT],
  ])('%s', (_n, caller, target, expected, over) => {
    expect(outcome(facts(caller, target, over), { kind: 'remove' })).toBe(
      expected
    );
  });
});

describe('changeTeamMember: a target that left between the quick check and the lock', () => {
  it('is not-found and nothing is written', async () => {
    const calls: string[] = [];
    const tx = {
      $executeRaw: async () => calls.push('lock'),
      teamMember: {
        findFirst: async ({ where }: { where: { id?: string } }) =>
          where.id ? null : { role: 'OWNER' },
        update: async () => calls.push('update'),
        count: async () => calls.push('count'),
      },
    };
    const db = {
      $transaction: async (fn: (t: never) => unknown) => fn(tx as never),
    };
    const result = await changeTeamMember(
      'team',
      'gone',
      { id: 'actor', role: 'USER' },
      { kind: 'remove' },
      db as never
    );
    expect(result).toEqual({ status: 'not-found' });
    expect(calls).toEqual(['lock']);
  });
});
