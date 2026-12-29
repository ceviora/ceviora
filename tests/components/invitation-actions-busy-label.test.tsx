/**
 * QA 2026-12-05 (browser check of the invitation page): pressing Decline turned the Accept button into "Sending…" and
 * left Decline as it was. Only the button that was pressed says it is sending; the other one is unavailable
 * (aria-disabled) under its own name (WCAG 4.1.2 / 3.3.2).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  act,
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

const reply = (status: number) =>
  new Response(JSON.stringify({}), {
    status,
    headers: { 'content-type': 'application/json' },
  });

function pressAndHold(which: 'Accept' | 'Decline') {
  let finish!: (r: Response) => void;
  vi.stubGlobal(
    'fetch',
    vi.fn().mockReturnValue(new Promise<Response>(r => (finish = r)))
  );
  render(<InvitationActions mode="ready" token="tok" teamName="Team Red" />, {
    wrapper: i18nWrapper('en'),
  });
  const [acceptBtn, declineBtn] = screen.getAllByRole('button').slice(0, 2);
  const pressed = which === 'Accept' ? acceptBtn! : declineBtn!;
  pressed.focus();
  fireEvent.click(pressed);
  return {
    acceptBtn: acceptBtn!,
    declineBtn: declineBtn!,
    finish: () => finish(reply(500)),
  };
}

describe('InvitationActions: the sending label', () => {
  it('a pressed Decline says it is sending, and Accept keeps its name', async () => {
    const { acceptBtn, declineBtn, finish } = pressAndHold('Decline');
    await waitFor(() => expect(declineBtn).toHaveTextContent(t.working));
    expect(acceptBtn).toHaveTextContent(t.accept);
    expect(acceptBtn).toHaveAttribute('aria-disabled', 'true');
    await act(async () => finish());
    await waitFor(() => expect(declineBtn).toHaveTextContent(t.decline));
    expect(acceptBtn).toHaveTextContent(t.accept);
  });

  it('a pressed Accept says it is sending, and Decline keeps its name', async () => {
    const { acceptBtn, declineBtn, finish } = pressAndHold('Accept');
    await waitFor(() => expect(acceptBtn).toHaveTextContent(t.working));
    expect(declineBtn).toHaveTextContent(t.decline);
    expect(declineBtn).toHaveAttribute('aria-disabled', 'true');
    await act(async () => finish());
    await waitFor(() => expect(acceptBtn).toHaveTextContent(t.accept));
  });
  it('a second press on the other button while the first answer is out changes nothing (CRO-1)', async () => {
    const { acceptBtn, declineBtn, finish } = pressAndHold('Accept');
    await waitFor(() => expect(acceptBtn).toHaveTextContent(t.working));
    fireEvent.click(declineBtn);
    expect(acceptBtn).toHaveTextContent(t.working);
    expect(declineBtn).toHaveTextContent(t.decline);
    expect(fetch).toHaveBeenCalledTimes(1);
    await act(async () => finish());
    await waitFor(() => expect(acceptBtn).toHaveTextContent(t.accept));
  });
});
