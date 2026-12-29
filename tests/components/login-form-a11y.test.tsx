/**
 * The sign-in form tells assistive technology what went wrong (WCAG 4.1.3, 3.3.1, 3.3.2): both fields point at the
 * message, and they are marked invalid only when the server said the credentials were not acceptable (401, 400). Then
 * the message is the fields' description and not also an alert (W3-1: it was read three times); other failures are an
 * alert. The form is aria-busy while it waits, and no decorative "show password" icon pretends to be a control.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
} from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import LoginForm from '@/app/login/components/login-form';
import { getMessages } from '@/app/lib/i18n/messages';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(''),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const t = getMessages('ja').auth;

function submit(fetchMock: ReturnType<typeof vi.fn>) {
  vi.stubGlobal('fetch', fetchMock);
  rtlRender(<LoginForm />, { wrapper: i18nWrapper('ja') });
  fireEvent.change(document.getElementById('email')!, {
    target: { value: 'a@example.com' },
  });
  fireEvent.change(document.getElementById('password')!, {
    target: { value: 'wrong password' },
  });
  fireEvent.submit(document.querySelector('form')!);
}

const fields = () => [
  document.getElementById('email')!,
  document.getElementById('password')!,
];

describe('LoginForm failure', () => {
  it.each([
    [401, t.invalid],
    [400, t.badRequest],
  ])(
    '%i: a message that both invalid fields point at',
    async (status, text) => {
      submit(vi.fn().mockResolvedValue({ ok: false, status }));
      const message = (await screen.findByText(text)).closest(
        '[id]'
      ) as HTMLElement;
      expect(message).toHaveTextContent(text);
      expect(message.id).toBeTruthy();
      expect(screen.queryByRole('alert')).toBeNull();
      for (const field of fields()) {
        expect(field).toHaveAttribute('aria-invalid', 'true');
        expect(field.getAttribute('aria-describedby')).toBe(message.id);
      }
    }
  );

  it.each([
    [423, t.locked],
    [429, t.tooMany],
    [500, t.failed],
  ])(
    '%i: described by the alert, but the fields are not marked invalid',
    async (status, text) => {
      submit(vi.fn().mockResolvedValue({ ok: false, status }));
      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent(text);
      for (const field of fields()) {
        expect(field).not.toHaveAttribute('aria-invalid');
        expect(field.getAttribute('aria-describedby')).toBe(alert.id);
      }
    }
  );

  it('a network failure is not the fields fault either', async () => {
    submit(vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(t.failed);
    for (const field of fields()) {
      expect(field).not.toHaveAttribute('aria-invalid');
      expect(field).toHaveAttribute('aria-describedby', alert.id);
    }
  });

  it('the marks go away when the form is submitted again', async () => {
    let finish!: (value: { ok: boolean; status: number }) => void;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 401 })
      .mockReturnValueOnce(
        new Promise(resolve => {
          finish = resolve;
        })
      );
    submit(fetchMock);
    await screen.findByText(t.invalid);
    fireEvent.submit(document.querySelector('form')!);
    await waitFor(() => expect(screen.queryByText(t.invalid)).toBeNull());
    for (const field of fields()) {
      expect(field).not.toHaveAttribute('aria-invalid');
      expect(field).not.toHaveAttribute('aria-describedby');
    }
    finish({ ok: false, status: 401 });
    await screen.findByText(t.invalid);
  });

  it('there is no alert before anything went wrong', () => {
    rtlRender(<LoginForm />, { wrapper: i18nWrapper('ja') });
    expect(screen.queryByRole('alert')).toBeNull();
    for (const field of fields()) {
      expect(field).not.toHaveAttribute('aria-invalid');
      expect(field).not.toHaveAttribute('aria-describedby');
    }
  });
});

describe('LoginForm busy state', () => {
  it('is aria-busy only while the request is in flight', async () => {
    let finish!: (value: { ok: boolean; status: number }) => void;
    submit(
      vi.fn().mockReturnValue(
        new Promise(resolve => {
          finish = resolve;
        })
      )
    );
    const form = document.querySelector('form')!;
    await waitFor(() => expect(form).toHaveAttribute('aria-busy', 'true'));
    finish({ ok: false, status: 401 });
    await waitFor(() => expect(form).toHaveAttribute('aria-busy', 'false'));
  });
});

describe('LoginForm password field', () => {
  it('has no decorative toggle: the field takes the full width and nothing sits over it', () => {
    rtlRender(<LoginForm />, { wrapper: i18nWrapper('ja') });
    const password = document.getElementById('password')!;
    expect(password.className).not.toMatch(/\bpr-12\b/);
    expect(password.parentElement!.querySelector('svg')).toBeNull();
    expect(screen.getAllByRole('button')).toHaveLength(1);
  });
});
