/**
 * WCAG W3-1 / W3-2 (Orca + Chrome, 2026-12-14; CRO / PDA review): a sign-in failure is told once, by every screen reader.
 *
 * - A failure that is the fields' fault is not an alert (Orca read it three times). It is told by moving the focus to
 *   the field, which is described before the focus arrives, so the move reads the name, "invalid" and the message.
 * - The description of the focused field never changes in place: Orca reads such a change, VoiceOver and JAWS do not.
 *   The focused field's marks wait until the focus leaves it; when the focus is already on the field the failure is
 *   about, a status region says the message.
 * - Failures that are not the fields' fault keep the alert (the focus goes to the button).
 * - The form checks the fields itself (noValidate): each empty field and an address that is not one get their own
 *   text, and nothing is sent.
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
  vi.useRealTimers();
});

const email = () => document.getElementById('email') as HTMLInputElement;
const password = () => document.getElementById('password') as HTMLInputElement;
const button = () =>
  document.querySelector('button[type="submit"]') as HTMLButtonElement;
const form = () => document.querySelector('form')!;
const status = () => screen.getByRole('status');

/** Renders the form with the two fields typed in: [email, password]. */
function setup(
  locale: 'ja' | 'en',
  [mail, pw]: readonly [string, string],
  fetchMock = vi.fn()
) {
  vi.stubGlobal('fetch', fetchMock);
  const view = rtlRender(<LoginForm />, { wrapper: i18nWrapper(locale) });
  fireEvent.change(email(), { target: { value: mail } });
  fireEvent.change(password(), { target: { value: pw } });
  return { fetchMock, view };
}

const describedText = (el: HTMLElement) =>
  (el.getAttribute('aria-describedby') ?? '')
    .split(/\s+/)
    .filter(Boolean)
    .map(id => document.getElementById(id)?.textContent ?? '')
    .join(' ');

/** Records, at each focus event on el, its description, its invalid mark and whether the form is busy. */
function onFocus(el: HTMLElement) {
  const seen: {
    described: string;
    invalid: string | null;
    busy: string | null;
  }[] = [];
  el.addEventListener('focus', () =>
    seen.push({
      described: describedText(el),
      invalid: el.getAttribute('aria-invalid'),
      busy: form().getAttribute('aria-busy'),
    })
  );
  return seen;
}

describe.each(['ja', 'en'] as const)('sign-in failure (%s)', locale => {
  const t = getMessages(locale).auth;

  it.each([
    [401, t.invalid],
    [400, t.badRequest],
  ])(
    '%i: the focus moves to an email field that already carries the message, and no alert',
    async (code, text) => {
      setup(
        locale,
        ['a@example.com', 'wrong password'],
        vi.fn().mockResolvedValue({ ok: false, status: code })
      );
      const seen = onFocus(email());
      password().focus();
      fireEvent.submit(form());
      await waitFor(() => expect(document.activeElement).toBe(email()));
      expect(seen).toEqual([
        { described: text, invalid: 'true', busy: 'false' },
      ]);
      expect(screen.queryByRole('alert')).toBeNull();
    }
  );

  it('the focused field is not changed in place: the password field is marked once the focus has left it', async () => {
    let finish!: (value: { ok: boolean; status: number }) => void;
    setup(
      locale,
      ['a@example.com', 'wrong password'],
      vi.fn().mockReturnValue(new Promise(r => (finish = r)))
    );
    password().focus();
    fireEvent.submit(form());
    finish({ ok: false, status: 401 });
    await waitFor(() =>
      expect(email()).toHaveAttribute('aria-invalid', 'true')
    );
    expect(document.activeElement).toBe(password());
    expect(password()).not.toHaveAttribute('aria-invalid');
    expect(password()).not.toHaveAttribute('aria-describedby');
    await waitFor(() => expect(document.activeElement).toBe(email()));
    expect(password()).toHaveAttribute('aria-invalid', 'true');
    expect(describedText(password())).toContain(t.invalid);
    expect(status().textContent).toBe('');
  });

  it('the focus is already on the field: the status region says the message, and says it again on the same failure', async () => {
    const { fetchMock } = setup(locale, ['a@example.com', '']);
    password().focus();
    fireEvent.submit(form());
    await waitFor(() => expect(status().textContent).toBe(t.passwordRequired));
    expect(document.activeElement).toBe(password());
    expect(password()).not.toHaveAttribute('aria-describedby');
    fireEvent.submit(form());
    expect(status().textContent).toBe('');
    await waitFor(() => expect(status().textContent).toBe(t.passwordRequired));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.blur(password());
    expect(password()).toHaveAttribute('aria-invalid', 'true');
    expect(describedText(password())).toContain(t.passwordRequired);
  });

  it('a focus the person moved while the form waited is not pulled back', async () => {
    setup(locale, ['', 'secret value']);
    button().focus();
    fireEvent.submit(form());
    password().focus();
    await new Promise(r => setTimeout(r, 400));
    expect(document.activeElement).toBe(password());
    expect(email()).toHaveAttribute('aria-invalid', 'true');
  });

  it('a focus moved while the form waited stays, and the status region says the message instead', async () => {
    setup(locale, ['', 'secret value']);
    button().focus();
    fireEvent.submit(form());
    password().focus();
    await waitFor(() => expect(status().textContent).toBe(t.emailRequired));
    expect(document.activeElement).toBe(password());
  });

  it('a focus outside the form is not pulled in: the status region says the refusal', async () => {
    let finish!: (value: { ok: boolean; status: number }) => void;
    setup(
      locale,
      ['a@example.com', 'wrong password'],
      vi.fn().mockReturnValue(new Promise(r => (finish = r)))
    );
    const outside = document.createElement('a');
    outside.href = '#elsewhere';
    document.body.appendChild(outside);
    button().focus();
    fireEvent.submit(form());
    outside.focus();
    finish({ ok: false, status: 401 });
    await waitFor(() => expect(status().textContent).toBe(t.invalid));
    expect(document.activeElement).toBe(outside);
    expect(email()).toHaveAttribute('aria-invalid', 'true');
    outside.remove();
  });

  it('the field with the focus shows the red border at once, while its ARIA marks wait', async () => {
    setup(locale, ['', '']);
    email().focus();
    fireEvent.submit(form());
    await waitFor(() => expect(status().textContent).toBe(t.badRequest));
    expect(email()).not.toHaveAttribute('aria-invalid');
    expect(email()).toHaveAttribute('data-invalid', 'true');
    expect(password()).toHaveAttribute('data-invalid', 'true');
  });

  it('once the focus leaves the held field it is marked and the status region is emptied', async () => {
    setup(locale, ['a@example.com', '']);
    password().focus();
    fireEvent.submit(form());
    await waitFor(() => expect(status().textContent).toBe(t.passwordRequired));
    fireEvent.blur(password());
    expect(password()).toHaveAttribute('aria-invalid', 'true');
    expect(status().textContent).toBe('');
  });

  it('both fields empty, one filled in: the other keeps its mark with its own text', async () => {
    setup(locale, ['', '']);
    button().focus();
    fireEvent.submit(form());
    await waitFor(() => expect(document.activeElement).toBe(email()));
    fireEvent.change(password(), { target: { value: 'x' } });
    expect(password()).not.toHaveAttribute('aria-invalid');
    expect(email()).toHaveAttribute('aria-invalid', 'true');
    expect(describedText(email())).toContain(t.emailRequired);
  });

  it("a failure that is not the fields' fault leaves a focus the person moved since sending", async () => {
    let finish!: (value: { ok: boolean; status: number }) => void;
    setup(
      locale,
      ['a@example.com', 'secret value'],
      vi.fn().mockReturnValue(new Promise(r => (finish = r)))
    );
    button().focus();
    fireEvent.submit(form());
    email().focus();
    finish({ ok: false, status: 500 });
    await screen.findByRole('alert');
    await new Promise(r => setTimeout(r, 50));
    expect(document.activeElement).toBe(email());
  });

  it('a focus moved inside the form while the request was out is not pulled to the email field', async () => {
    let finish!: (value: { ok: boolean; status: number }) => void;
    setup(
      locale,
      ['a@example.com', 'wrong password'],
      vi.fn().mockReturnValue(new Promise(r => (finish = r)))
    );
    button().focus();
    fireEvent.submit(form());
    password().focus();
    finish({ ok: false, status: 401 });
    await waitFor(() => expect(status().textContent).toBe(t.invalid));
    expect(document.activeElement).toBe(password());
  });

  it('the status message is emptied at the next move of the focus', async () => {
    setup(locale, ['', 'secret value']);
    button().focus();
    fireEvent.submit(form());
    password().focus();
    await waitFor(() => expect(status().textContent).toBe(t.emailRequired));
    fireEvent.focus(button());
    expect(status().textContent).toBe('');
  });

  it('a focus moved meanwhile to a field the message describes is not told a second time', async () => {
    setup(locale, ['', '']);
    email().focus();
    fireEvent.submit(form());
    // the password field is described by the message at once (the email field is held)
    expect(describedText(password())).toContain(t.badRequest);
    password().focus();
    await new Promise(r => setTimeout(r, 400));
    expect(status().textContent).toBe('');
  });

  it('the decorative icons are hidden from screen readers', () => {
    rtlRender(<LoginForm />, { wrapper: i18nWrapper(locale) });
    for (const svg of form().querySelectorAll('svg'))
      expect(svg).toHaveAttribute('aria-hidden', 'true');
  });

  it.each([423, 429, 500])(
    '%i: the message stays an alert and the focus goes to the button',
    async code => {
      setup(
        locale,
        ['a@example.com', 'secret value'],
        vi.fn().mockResolvedValue({ ok: false, status: code })
      );
      fireEvent.submit(form());
      const alert = await screen.findByRole('alert');
      await waitFor(() => expect(document.activeElement).toBe(button()));
      expect(alert.textContent).not.toBe('');
      expect(email()).not.toHaveAttribute('aria-invalid');
    }
  );

  it('the form checks the fields itself (no browser bubble), and takes no longer values than the server', () => {
    rtlRender(<LoginForm />, { wrapper: i18nWrapper(locale) });
    expect(form().noValidate).toBe(true);
    expect(email().maxLength).toBe(254);
    expect(password().maxLength).toBe(1024);
  });

  it('an email address that is not one: the own reason with an example, on the email field, nothing sent', async () => {
    const { fetchMock } = setup(locale, [
      'admin@example.testabc@example.test',
      'secret value',
    ]);
    const seen = onFocus(email());
    password().focus();
    fireEvent.submit(form());
    await waitFor(() => expect(document.activeElement).toBe(email()));
    expect(seen).toEqual([
      { described: t.emailFormat, invalid: 'true', busy: 'false' },
    ]);
    expect(t.emailFormat).toContain('you@example.com');
    expect(password()).not.toHaveAttribute('aria-invalid');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['email', ['  ', 'secret value'], 'emailRequired'],
    ['password', ['a@example.com', ''], 'passwordRequired'],
  ] as const)(
    'an empty %s field: its own reason on that field, the focus there, nothing sent',
    async (which, values, key) => {
      const { fetchMock } = setup(locale, values);
      const target = which === 'email' ? email() : password();
      const other = which === 'email' ? password() : email();
      const seen = onFocus(target);
      button().focus();
      fireEvent.submit(form());
      await waitFor(() => expect(document.activeElement).toBe(target));
      expect(seen).toEqual([
        { described: t[key], invalid: 'true', busy: 'false' },
      ]);
      expect(other).not.toHaveAttribute('aria-invalid');
      expect(screen.queryByRole('alert')).toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
    }
  );

  it('both fields empty: the focus goes to the email field, both are marked', async () => {
    setup(locale, ['', '']);
    button().focus();
    fireEvent.submit(form());
    await waitFor(() => expect(document.activeElement).toBe(email()));
    expect(describedText(email())).toContain(t.badRequest);
    expect(password()).toHaveAttribute('aria-invalid', 'true');
  });

  it('a change to a marked field clears the old reason', async () => {
    setup(locale, ['not-an-address', 'secret value']);
    button().focus();
    fireEvent.submit(form());
    await waitFor(() => expect(document.activeElement).toBe(email()));
    expect(email()).toHaveAttribute('aria-invalid', 'true');
    fireEvent.change(email(), { target: { value: 'a@example.co' } });
    expect(email()).not.toHaveAttribute('aria-invalid');
    expect(email()).not.toHaveAttribute('aria-describedby');
    expect(screen.queryByText(t.emailFormat)).toBeNull();
  });

  it('a fixed field is sent on the next try', async () => {
    const { fetchMock } = setup(
      locale,
      ['not-an-address', 'secret value'],
      vi.fn().mockResolvedValue({ ok: false, status: 401 })
    );
    fireEvent.submit(form());
    await waitFor(() => expect(document.activeElement).toBe(email()));
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.change(email(), { target: { value: 'a@example.com' } });
    fireEvent.submit(form());
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    // the focus is on the email field, which the refusal is about: told by the status region
    await waitFor(() => expect(status().textContent).toBe(t.invalid));
  });

  it('leaves no timer behind when the form goes away while it waits', () => {
    vi.useFakeTimers();
    const { view } = setup(locale, ['', 'secret value']);
    button().focus();
    const before = vi.getTimerCount();
    fireEvent.submit(form());
    // the form's wait for the focus move is the one new timer
    expect(vi.getTimerCount()).toBe(before + 1);
    view.unmount();
    expect(vi.getTimerCount()).toBeLessThanOrEqual(before);
  });
});
