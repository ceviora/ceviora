/**
 * After an invitation is answered the buttons are gone and the result text takes the focus (WCAG 2.4.3); the hand-over
 * is the shared hook's (`useBusyAction` with the result as its fallback).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import { InvitationActions } from '@/app/teams/accept-invitation/InvitationActions';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const reply = (status: number, body: unknown = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

describe('the answer to an invitation', () => {
  it.each([
    ['Accept', 'You joined Team Red.'],
    ['Decline', /declined/i],
  ])(
    '%s: the result takes the focus from the button that is gone',
    async (name, text) => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(reply(200, { teamId: 't' }))
      );
      render(
        <InvitationActions mode="ready" token="tok" teamName="Team Red" />,
        {
          wrapper: i18nWrapper('en'),
        }
      );
      const button = screen.getByRole('button', {
        name: new RegExp(`^${name}`),
      });
      button.focus();
      fireEvent.click(button);
      const result = await screen.findByText(text);
      await waitFor(() => expect(document.activeElement).toBe(result));
      expect(button.isConnected).toBe(false);
    }
  );
});
