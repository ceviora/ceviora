/** The body of an invitation: the personal note is bounded at 1000 characters */
import { describe, expect, it } from 'vitest';
import { inviteMemberSchema } from '@/app/lib/teams/invite-schema';

const body = (message?: string) => ({ email: 'a@example.test', message });

describe('inviteMemberSchema', () => {
  it('accepts a message of 1000 characters and no message at all', () => {
    expect(inviteMemberSchema.safeParse(body('x'.repeat(1000))).success).toBe(
      true
    );
    expect(inviteMemberSchema.safeParse(body()).success).toBe(true);
  });

  it('refuses a message of 1001 characters', () => {
    expect(inviteMemberSchema.safeParse(body('x'.repeat(1001))).success).toBe(
      false
    );
  });

  it('defaults the role to MEMBER', () => {
    const parsed = inviteMemberSchema.parse(body());
    expect(parsed.role).toBe('MEMBER');
  });
});
