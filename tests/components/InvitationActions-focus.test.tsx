/**
 * The invitation buttons keep the keyboard focus while the answer is out and get it back after a refusal (WCAG 2.4.3):
 * aria-disabled instead of disabled, a second press is ignored, and the focus returns to the button that was pressed.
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
import { getMessages } from '@/app/lib/i18n/messages';
import { InvitationActions } from '@/app/teams/accept-invitation/InvitationActions';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

const t = getMessages('en').invitation;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const view = () =>
  render(<InvitationActions mode="ready" token="tok" teamName="Team Red" />, {
    wrapper: i18nWrapper('en'),
  });
const accept = () => screen.getByRole('button', { name: /Accept|Sending/ });
const decline = () => screen.getByRole('button', { name: t.decline });
const reply = (status: number, body: unknown = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

describe('InvitationActions focus', () => {
  it('while the answer is out both buttons are aria-disabled (not disabled) and a second press does nothing', async () => {
    let finish!: (r: Response) => void;
    const fetchMock = vi
      .fn()
      .mockReturnValue(new Promise<Response>(r => (finish = r)));
    vi.stubGlobal('fetch', fetchMock);
    view();
    accept().focus();
    fireEvent.click(accept());
    await waitFor(() =>
      expect(accept()).toHaveAttribute('aria-disabled', 'true')
    );
    expect(decline()).toHaveAttribute('aria-disabled', 'true');
    expect(accept()).not.toBeDisabled();
    expect(decline()).not.toBeDisabled();
    expect(document.activeElement).toBe(accept());
    fireEvent.click(accept());
    fireEvent.click(decline());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    finish(reply(500));
    await screen.findByRole('alert');
  });

  it('after a refused accept the focus is back on the accept button', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply(500)));
    view();
    fireEvent.click(accept());
    await screen.findByRole('alert');
    await waitFor(() => expect(document.activeElement).toBe(accept()));
    expect(accept()).not.toHaveAttribute('aria-disabled');
  });

  it('after a refused decline the focus is back on the decline button', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply(429)));
    view();
    fireEvent.click(decline());
    await screen.findByText(t.tooMany);
    await waitFor(() => expect(document.activeElement).toBe(decline()));
  });

  it('a second attempt after a failure is sent', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(reply(500))
      .mockResolvedValueOnce(reply(200, { teamId: 't' }));
    vi.stubGlobal('fetch', fetchMock);
    view();
    fireEvent.click(accept());
    await screen.findByRole('alert');
    fireEvent.click(accept());
    await screen.findByText('You joined Team Red.');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
