/**
 * "Reset everything" on the notification settings (the shared ConfirmDialog): its buttons wait with aria-disabled (the
 * focus stays in the dialog), Cancel does nothing while the reset is out, and after the answer the focus is on the
 * control that opened the question (WCAG 2.4.3).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import { getMessages } from '@/app/lib/i18n/messages';
import { NotificationsCard } from '@/app/dashboard/settings/NotificationsCard';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));
vi.mock('@/hooks/useAuth', () => ({
  useAuth: () => ({
    user: { name: 'N', email: 'n@example.com', role: 'ADMIN' },
  }),
}));

const t = getMessages('ja').settings.notify;
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => (resolve = res));
  return { promise, resolve };
}
const preferences = {
  preferences: [
    {
      id: null,
      channel: 'EMAIL',
      isEnabled: true,
      settings: { email: null, digestEnabled: false, digestFrequency: 'daily' },
      severityFilter: [],
    },
    {
      id: null,
      channel: 'SLACK',
      isEnabled: false,
      settings: { webhookUrl: null, channel: null },
      severityFilter: [],
    },
    {
      id: null,
      channel: 'WEBHOOK',
      isEnabled: false,
      settings: {
        url: null,
        method: 'POST',
        headers: {},
        includeMetadata: true,
      },
      severityFilter: [],
    },
  ],
};
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function open() {
  const d = deferred<Response>();
  const fetchMock = vi.fn(
    async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const method = (init.method ?? 'GET').toUpperCase();
      if (method === 'DELETE') return d.promise;
      if (String(input) === '/api/notifications/preferences')
        return json(200, preferences);
      return json(404, {});
    }
  );
  vi.stubGlobal('fetch', fetchMock);
  rtlRender(<NotificationsCard />, { wrapper: i18nWrapper('ja') });
  const trigger = await screen.findByRole('button', { name: t.reset });
  trigger.focus();
  fireEvent.click(trigger);
  const dialog = await screen.findByRole('dialog');
  const confirm = within(dialog).getByRole('button', { name: t.resetConfirm });
  confirm.focus();
  fireEvent.click(confirm);
  return { d, trigger, dialog, confirm, fetchMock };
}
const deletes = (m: ReturnType<typeof vi.fn>) =>
  m.mock.calls.filter(
    ([, i]) => (i as RequestInit | undefined)?.method === 'DELETE'
  ).length;

describe('the reset question', () => {
  it('waits with aria-disabled, keeps the focus on the confirm button, and Cancel does nothing meanwhile', async () => {
    const { d, dialog, confirm, fetchMock } = await open();
    await waitFor(() =>
      expect(confirm).toHaveAttribute('aria-disabled', 'true')
    );
    expect(confirm).not.toBeDisabled();
    expect(document.activeElement).toBe(confirm);
    fireEvent.click(confirm);
    expect(deletes(fetchMock)).toBe(1);
    const cancel = within(dialog).getByRole('button', { name: 'キャンセル' });
    expect(cancel).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(cancel);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    d.resolve(json(200, {}));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('after the answer the focus is on the control that opened the question, whatever the answer was', async () => {
    const { d, trigger } = await open();
    d.resolve(json(500, {}));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(screen.getByTestId('notify-reset-error').textContent).not.toBe('');
  });

  it('when the browser dropped the focus meanwhile (the opener was replaced), the opener gets it back', async () => {
    const { d, trigger } = await open();
    d.resolve(json(200, {}));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    (document.activeElement as HTMLElement | null)?.blur();
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });
});
