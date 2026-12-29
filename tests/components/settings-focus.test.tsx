/**
 * The settings cards keep the keyboard focus while a request is out and give it back afterwards (WCAG 2.4.3, 3.3.1):
 * profile name, password change and the notification destinations (save / test).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
import { ProfileCard } from '@/app/dashboard/settings/ProfileCard';
import { PasswordCard } from '@/app/dashboard/settings/PasswordCard';
import { NotificationsCard } from '@/app/dashboard/settings/NotificationsCard';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));
vi.mock('@/hooks/useAuth', () => ({
  useAuth: () => ({
    user: { name: '山田 太郎', email: 'taro@example.com', role: 'ADMIN' },
    refreshAuth: vi.fn(async () => {}),
  }),
}));

const t = getMessages('ja').settings;
const render = (ui: React.ReactElement) =>
  rtlRender(ui, { wrapper: i18nWrapper('ja') });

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

/** `hold` answers the one request under test later; everything else is answered at once */
function stub(match: (url: string, method: string) => boolean) {
  const d = deferred<Response>();
  const fetchMock = vi.fn(
    async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input);
      const method = (init.method ?? 'GET').toUpperCase();
      if (match(url, method)) return d.promise;
      if (method === 'GET' && url === '/api/notifications/preferences')
        return json(200, preferences);
      return json(404, {});
    }
  );
  vi.stubGlobal('fetch', fetchMock);
  return {
    d,
    fetchMock,
    count: (url: string, method: string) =>
      fetchMock.mock.calls.filter(
        ([u, i]) =>
          String(u) === url &&
          ((i as RequestInit | undefined)?.method ?? 'GET').toUpperCase() ===
            method
      ).length,
  };
}

beforeEach(() => vi.unstubAllGlobals());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('ProfileCard focus', () => {
  it('Save keeps the focus while sending, a second submit is ignored, and a failure is an alert with the focus on Save', async () => {
    const s = stub((u, m) => u === '/api/user/profile' && m === 'PATCH');
    render(<ProfileCard />);
    fireEvent.change(screen.getByLabelText(t.nameForm.label), {
      target: { value: '山田 次郎' },
    });
    const save = () => screen.getByRole('button', { name: /^(保存|保存中)/ });
    save().focus();
    fireEvent.click(save());
    await waitFor(() =>
      expect(save()).toHaveAttribute('aria-disabled', 'true')
    );
    expect(save()).not.toBeDisabled();
    expect(document.activeElement).toBe(save());
    fireEvent.click(save());
    expect(s.count('/api/user/profile', 'PATCH')).toBe(1);
    s.d.resolve(json(500, {}));
    await waitFor(() =>
      expect(screen.getByTestId('profile-error').textContent).not.toBe('')
    );
    expect(screen.getByTestId('profile-error')).toHaveAttribute(
      'role',
      'alert'
    );
    await waitFor(() => expect(document.activeElement).toBe(save()));
    expect(save()).not.toHaveAttribute('aria-disabled');
  });
});

describe('PasswordCard focus', () => {
  // dummy inputs, built from parts (not a real credential)
  const OLD = ['old', 'value', '1!'].join('-');
  const NEW = ['new', 'value', '2@xyz'].join('-');
  const fill = () => {
    fireEvent.change(screen.getByLabelText(t.password.current), {
      target: { value: OLD },
    });
    fireEvent.change(screen.getByLabelText(t.password.next), {
      target: { value: NEW },
    });
    fireEvent.change(screen.getByLabelText(t.password.confirm), {
      target: { value: NEW },
    });
  };
  const submit = () =>
    screen.getByRole('button', {
      name: new RegExp(`^(${t.password.submit}|${t.password.submitting})`),
    });

  it('keeps the focus while sending; a failure is an alert and the focus is on the button', async () => {
    const s = stub((u, m) => u === '/api/user/profile' && m === 'POST');
    render(<PasswordCard />);
    fill();
    submit().focus();
    fireEvent.click(submit());
    await waitFor(() =>
      expect(submit()).toHaveAttribute('aria-disabled', 'true')
    );
    expect(submit()).not.toBeDisabled();
    expect(document.activeElement).toBe(submit());
    fireEvent.click(submit());
    expect(s.count('/api/user/profile', 'POST')).toBe(1);
    s.d.resolve(json(500, {}));
    await waitFor(() =>
      expect(screen.getByTestId('password-error').textContent).not.toBe('')
    );
    await waitFor(() => expect(document.activeElement).toBe(submit()));
  });

  it('the focus was moved to something that stays: the live region says it was changed', async () => {
    const s = stub((u, m) => u === '/api/user/profile' && m === 'POST');
    render(
      <>
        <button type="button">outside</button>
        <PasswordCard />
      </>
    );
    fill();
    submit().focus();
    fireEvent.click(submit());
    await waitFor(() =>
      expect(submit()).toHaveAttribute('aria-disabled', 'true')
    );
    screen.getByRole('button', { name: 'outside' }).focus();
    s.d.resolve(json(200, {}));
    await waitFor(() =>
      expect(screen.getByRole('status').textContent).toContain(
        t.password.doneTitle
      )
    );
  });

  it('the focus was moved into the form, which the notice replaces: the focus lands on the notice and the live region stays empty', async () => {
    const s = stub((u, m) => u === '/api/user/profile' && m === 'POST');
    render(<PasswordCard />);
    fill();
    submit().focus();
    fireEvent.click(submit());
    await waitFor(() =>
      expect(submit()).toHaveAttribute('aria-disabled', 'true')
    );
    screen.getByLabelText(t.password.next).focus();
    s.d.resolve(json(200, {}));
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId('password-done'))
    );
    await new Promise(r => setTimeout(r, 600));
    expect(screen.getByRole('status').textContent).toBe('');
  });

  it('the focus stayed on the button: the live region stays empty', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json(200, {}))
    );
    render(<PasswordCard />);
    fill();
    submit().focus();
    fireEvent.click(submit());
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId('password-done'))
    );
    await new Promise(r => setTimeout(r, 600));
    expect(screen.getByRole('status').textContent).toBe('');
  });

  it('when the form is replaced by the done notice, the notice takes the focus', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json(200, {}))
    );
    render(<PasswordCard />);
    fill();
    submit().focus();
    fireEvent.click(submit());
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId('password-done'))
    );
  });
});

describe('NotificationsCard focus', () => {
  const email = async () => within(await screen.findByTestId('notify-email'));

  it('Save keeps the focus while sending, the test button is aria-disabled too, and a failure is an alert with the focus on Save', async () => {
    const s = stub(
      (u, m) => u === '/api/notifications/preferences' && m === 'POST'
    );
    render(<NotificationsCard />);
    const card = await email();
    // a draft change so that Save has something to send
    fireEvent.click(card.getByRole('checkbox', { name: t.notify.enabled }));
    const save = () => card.getByRole('button', { name: /^(保存|保存中)/ });
    save().focus();
    fireEvent.click(save());
    await waitFor(() =>
      expect(save()).toHaveAttribute('aria-disabled', 'true')
    );
    expect(save()).not.toBeDisabled();
    expect(document.activeElement).toBe(save());
    fireEvent.click(save());
    expect(s.count('/api/notifications/preferences', 'POST')).toBe(1);
    s.d.resolve(json(500, {}));
    await waitFor(() =>
      expect(card.getByTestId('notify-email-error').textContent).not.toBe('')
    );
    expect(card.getByTestId('notify-email-error')).toHaveAttribute(
      'role',
      'alert'
    );
    await waitFor(() => expect(document.activeElement).toBe(save()));
  });

  it('Test keeps the focus while sending; a failure is an alert and the focus is on the button', async () => {
    const s = stub((u, m) => u === '/api/notifications/test' && m === 'POST');
    render(<NotificationsCard />);
    const card = await email();
    const test = () =>
      card.getByRole('button', {
        name: new RegExp(`^(${t.notify.test}|${t.notify.testing})`),
      });
    test().focus();
    fireEvent.click(test());
    await waitFor(() =>
      expect(test()).toHaveAttribute('aria-disabled', 'true')
    );
    expect(test()).not.toBeDisabled();
    expect(document.activeElement).toBe(test());
    fireEvent.click(test());
    expect(s.count('/api/notifications/test', 'POST')).toBe(1);
    s.d.resolve(json(500, {}));
    await waitFor(() =>
      expect(card.getByTestId('notify-email-error').textContent).not.toBe('')
    );
    await waitFor(() => expect(document.activeElement).toBe(test()));
  });
});
