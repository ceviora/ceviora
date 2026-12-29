/** The buttons of the invitation page: the token goes in the POST body (not the URL), and each refusal has its own words. */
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
const TOKEN = 'tok123';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function stub(status: number, body: unknown) {
  const fetchMock = vi.fn().mockResolvedValue(
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    })
  );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}
const view = () =>
  render(<InvitationActions mode="ready" token={TOKEN} teamName="Team Red" />, {
    wrapper: i18nWrapper('en'),
  });

describe('InvitationActions', () => {
  it('accept posts the token in the body to the accept route and says it is done', async () => {
    const fetchMock = stub(200, { teamId: 'team-1' });
    view();
    fireEvent.click(screen.getByRole('button', { name: t.accept }));
    await screen.findByText('You joined Team Red.');
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe('/api/teams/invitations/accept');
    expect(String(url)).not.toContain('tok123');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ token: 'tok123' });
  });

  it('decline posts to the decline route', async () => {
    const fetchMock = stub(200, { teamId: 'team-1' });
    view();
    fireEvent.click(screen.getByRole('button', { name: t.decline }));
    await screen.findByText(t.declined);
    expect(String(fetchMock.mock.calls[0]![0])).toBe(
      '/api/teams/invitations/decline'
    );
  });

  it.each([
    [404, { error: 'Not found' }, t.unusableHint],
    [403, { error: 'Forbidden', code: 'EMAIL_NOT_VERIFIED' }, t.unverifiedHint],
    [429, { error: 'Too many requests' }, t.tooMany],
    [500, { error: 'Internal server error' }, t.failed],
  ])(
    'a %i answer is shown as its own text, and the buttons come back',
    async (status, body, text) => {
      stub(status, body);
      view();
      fireEvent.click(screen.getByRole('button', { name: t.accept }));
      expect(await screen.findByRole('alert')).toHaveTextContent(text);
      await waitFor(() =>
        expect(screen.getByRole('button', { name: t.accept })).toBeEnabled()
      );
    }
  );

  it('keeps the token in the address while the page is shown, and drops it after the answer', async () => {
    window.history.replaceState(
      null,
      '',
      '/teams/accept-invitation?token=tok123'
    );
    const fetchMock = stub(200, { teamId: 'team-1' });
    view();
    expect(window.location.search).toBe('?token=tok123');
    fireEvent.click(screen.getByRole('button', { name: t.accept }));
    await screen.findByText('You joined Team Red.');
    expect(window.location.search).toBe('');
    expect(window.location.pathname).toBe('/teams/accept-invitation');
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toEqual({
      token: 'tok123',
    });
  });

  it('drops the token when the answer is that the invitation cannot be used (404), keeps it after other failures', async () => {
    window.history.replaceState(
      null,
      '',
      '/teams/accept-invitation?token=tok123'
    );
    stub(500, { error: 'x' });
    view();
    fireEvent.click(screen.getByRole('button', { name: t.accept }));
    await screen.findByRole('alert');
    expect(window.location.search).toBe('?token=tok123');
    cleanup();
    stub(404, { error: 'Not found' });
    view();
    fireEvent.click(screen.getByRole('button', { name: t.accept }));
    await waitFor(() => expect(window.location.search).toBe(''));
  });

  it('an unverified account can decline but not accept; an unusable link offers neither', () => {
    const { unmount } = render(
      <InvitationActions token={TOKEN} mode="unverified" />,
      { wrapper: i18nWrapper('en') }
    );
    expect(screen.queryByRole('button', { name: t.accept })).toBeNull();
    expect(screen.getByRole('button', { name: t.decline })).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: t.switchAccount })
    ).toBeInTheDocument();
    unmount();
    render(<InvitationActions token={TOKEN} mode="unusable" />, {
      wrapper: i18nWrapper('en'),
    });
    expect(screen.queryByRole('button', { name: t.decline })).toBeNull();
    expect(
      screen.getByRole('button', { name: t.switchAccount })
    ).toBeInTheDocument();
  });

  it('switching account signs out and goes to the login with the way back', async () => {
    const fetchMock = stub(200, { success: true });
    const assign = vi.fn();
    vi.stubGlobal('location', {
      ...window.location,
      assign,
      search: '',
      pathname: '/teams/accept-invitation',
    });
    view();
    fireEvent.click(screen.getByRole('button', { name: t.switchAccount }));
    await waitFor(() => expect(assign).toHaveBeenCalled());
    expect(String(fetchMock.mock.calls[0]![0])).toBe('/api/auth/logout');
    expect(assign.mock.calls[0]![0]).toBe(
      `${window.location.origin}/login?next=${encodeURIComponent('/teams/accept-invitation?token=tok123')}`
    );
  });

  it('a different mode after an answer is a fresh state (no "joined" text under the unusable heading)', async () => {
    stub(200, { teamId: 'team-1' });
    const { rerender } = render(
      <InvitationActions
        key="ready"
        mode="ready"
        token={TOKEN}
        teamName="Team Red"
      />,
      { wrapper: i18nWrapper('en') }
    );
    fireEvent.click(screen.getByRole('button', { name: t.accept }));
    await screen.findByText('You joined Team Red.');
    rerender(<InvitationActions key="other" mode="unusable" token={TOKEN} />);
    expect(screen.queryByText(/You joined/)).toBeNull();
    expect(
      screen.getByRole('button', { name: t.switchAccount })
    ).toBeInTheDocument();
  });
});
