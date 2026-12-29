/**
 * The login `next` may also lead back to the page the invitation email links to (outside /dashboard), and only to that
 * exact path: nothing else outside the dashboard, no other host, no way to smuggle a different path in.
 */
import { describe, it, expect } from 'vitest';
import { safeNextPath, DEFAULT_NEXT } from '@/app/login/next';
import { INVITATION_PAGE_PATH } from '@/app/lib/teams/invitation-path';

describe('safeNextPath and the invitation page', () => {
  it('keeps the invitation page with its query', () => {
    expect(safeNextPath('/teams/accept-invitation?token=abc')).toBe(
      '/teams/accept-invitation?token=abc'
    );
    expect(INVITATION_PAGE_PATH).toBe('/teams/accept-invitation');
  });

  it.each([
    '/teams',
    '/teams/accept-invitation/extra',
    '/teams/accept-invitation/../dashboard-x',
    '/teams/other',
    '//evil.example/teams/accept-invitation',
    '/\\evil.example/teams/accept-invitation',
    'https://evil.example/teams/accept-invitation',
    '/teams/accept-invitation\n',
  ])('falls back to the dashboard for %j', value => {
    expect(safeNextPath(value)).toBe(DEFAULT_NEXT);
  });
});
