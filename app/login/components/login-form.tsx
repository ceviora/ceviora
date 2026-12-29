'use client';

import {
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import {
  ArrowRightIcon,
  EnvelopeIcon,
  KeyIcon,
} from '@heroicons/react/24/outline';
import { XCircleIcon } from '@heroicons/react/20/solid';
import { flushSync } from 'react-dom';
import { useRouter, useSearchParams } from 'next/navigation';
import { useBusyAction } from '@/app/lib/a11y/busy-action';
import { useI18n } from '@/app/lib/i18n/I18nProvider';
import type { Messages } from '@/app/lib/i18n/messages';
import { AuthContext } from '@/contexts/AuthContext';
import { safeNextPath } from '../next';

/** How long a successful sign-in waits for the next page before the form is given back */
export const LEAVE_TIMEOUT_MS = 10_000;

/**
 * How long a field failure waits between changing the page and telling it: between describing the field and moving the
 * focus there, or between emptying and filling the status region. The accessibility tree is updated after the DOM, and
 * a screen reader that gets both in one go reads the message twice (Orca, WCAG W3-1, measured 2026-12-14)
 */
const FOCUS_SETTLE_MS = 200;

/**
 * How long the status region keeps a message it has said. It has been read by then, and emptying it keeps a reader who
 * reads on in browse mode (which does not move the focus) from meeting it a second time after the message box (WCAG
 * 4.1.3, PDA-W6-1). Long enough that a slow speech rate is not cut off; to be checked by ear with VoiceOver and NVDA
 */
const STATUS_KEEP_MS = 10_000;

/** The longest values the sign-in route accepts (app/api/auth/login/route.ts, MAX_PASSWORD_LENGTH) */
const MAX_EMAIL_LENGTH = 254;
const MAX_PASSWORD_LENGTH = 1024;

type Field = 'email' | 'password';
/** Which fields a failure is about (null: none, it is not the fields' fault). */
type Invalid = Field | 'both' | null;
/**
 * hold: the field that had the focus when the failure came and that the failure is about. Its marks wait until the
 * focus leaves it: a change of the focused field's description is read by some screen readers (Orca) and by others not
 * at all (VoiceOver, JAWS), so the message is told by the focus move or by the status region instead (WCAG 4.1.3)
 */
/**
 * empty: the failure is the form's own check of empty fields (then fixing one field leaves the other marked), not the
 * server's refusal of the pair (then fixing either clears both)
 */
type Failure = {
  message: string;
  invalid: Invalid;
  hold: Field | null;
  empty?: boolean;
} | null;

/** The failure is about the field (whether or not its marks are held). */
const covers = (failure: Failure, field: Field) =>
  !!failure && (failure.invalid === 'both' || failure.invalid === field);

/** A field is marked invalid when the failure is about it (and it is not held). */
const marks = (failure: Failure, field: Field) =>
  covers(failure, field) && failure?.hold !== field;

/**
 * A field is described by the message when it is marked, or when the failure is about no field (then both point at the
 * alert). A one-field failure does not describe the other field.
 */
const described = (failure: Failure, field: Field) =>
  !!failure && (failure.invalid === null || marks(failure, field));

/** サーバーの英語のエラー文をそのまま出さず、状態コードから文言を選ぶ。 */
export function loginErrorMessage(status: number, t: Messages['auth']): string {
  if (status === 401) return t.invalid;
  if (status === 423) return t.locked;
  if (status === 400) return t.badRequest;
  if (status === 429) return t.tooMany;
  return t.failed;
}

export default function LoginForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { m } = useI18n();
  // read the context directly (not useAuth) so the form still renders without a provider; refreshAuth only exists inside one
  const auth = useContext(AuthContext);
  const t = m.auth;
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  // invalid: which fields the failure is about. 'both' when the server answered that the email or password is not
  // acceptable (401, 400); one field when the form's own check found it empty or not an email address. Locked,
  // rate-limited and network failures are not the fields' fault, so they mark none (null) (WCAG 3.3.1)
  const [failure, setFailure] = useState<Failure>(null);
  // Said once by the status region when a field failure cannot be told by moving the focus (it is already there)
  const [status, setStatus] = useState('');
  const errorId = useId();
  // While the request is out the controls stay focusable (readOnly / aria-disabled, not disabled): a disabled control
  // drops the focus to the page, and the person has to tab in from the top again (WCAG 2.4.3). One request at a time
  const { busy: loading, run } = useBusyAction();
  const emailRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const submitRef = useRef<HTMLButtonElement>(null);
  const stuckTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const describeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Clear the fallback below when the next page replaces this form
  useEffect(
    () => () => {
      if (stuckTimer.current) clearTimeout(stuckTimer.current);
      if (describeTimer.current) clearTimeout(describeTimer.current);
    },
    []
  );

  const target = (invalid: Invalid) =>
    invalid === 'password'
      ? passwordRef.current
      : invalid
        ? emailRef.current
        : submitRef.current;

  // Where the focus was when the form was sent
  const sentFrom = useRef<Element | null>(null);

  // After a failure that is not the fields' fault the focus goes back to the button, unless the person has moved it
  // since the form was sent (WCAG 2.4.3, 3.2.2)
  useEffect(() => {
    if (!failure || failure.invalid) return;
    const active = document.activeElement;
    if (active && active !== document.body && active !== sentFrom.current)
      return;
    submitRef.current?.focus();
  }, [failure]);

  // The status region's message has been said once. It is emptied at the next move of the focus anywhere on the page
  // (also outside the form: CRO-8, and to nowhere: a focusout with no next element), or after STATUS_KEEP_MS, so that reading on does not meet it a second time after
  // the message box (WCAG 4.1.3, PDA-W6-1). Not while the form waits to tell it (describeTimer)
  // (a layout effect: the listeners are in place as the message is put in, so a focus move right after is not missed)
  useLayoutEffect(() => {
    if (!status) return;
    const empty = () => {
      if (!describeTimer.current) setStatus('');
    };
    const keep = setTimeout(empty, STATUS_KEEP_MS);
    const lost = (e: FocusEvent) => {
      if (!e.relatedTarget) empty();
    };
    document.addEventListener('focusin', empty);
    document.addEventListener('focusout', lost);
    return () => {
      clearTimeout(keep);
      document.removeEventListener('focusin', empty);
      document.removeEventListener('focusout', lost);
    };
  }, [status]);

  const clearTimer = () => {
    if (describeTimer.current) clearTimeout(describeTimer.current);
    describeTimer.current = null;
  };

  const fieldOf = (el: Element | null): Field | null =>
    el && el === emailRef.current
      ? 'email'
      : el && el === passwordRef.current
        ? 'password'
        : null;

  // A failure that is the fields' fault is told by the field, not by an alert (with the alert, Orca read it three
  // times: WCAG W3-1). The focused field's marks are held (see Failure). Then:
  // - the focus is on the form but not on the target field: the target field is described first and the focus moves
  //   there after FOCUS_SETTLE_MS, so the move reads the name, "invalid" and the message once
  // - otherwise (the focus is already on the target field, has left the form, or the person moves it meanwhile): the
  //   focus stays, and the status region says the message (emptied first, so that the same failure twice is said
  //   twice). A held field is marked when the focus leaves it
  const failFields = (
    message: string,
    invalid: Exclude<Invalid, null>,
    empty = false
  ) => {
    clearTimer();
    const field = target(invalid);
    const active = document.activeElement;
    const form = submitRef.current?.form;
    const onForm =
      !active || active === document.body || !!form?.contains(active);
    // A focus the person moved while the request was out is theirs: it is not moved again (WCAG 2.4.3, 3.2.2)
    const unmoved =
      !active || active === document.body || active === sentFrom.current;
    const focused = fieldOf(active);
    const hold =
      focused && covers({ message, invalid, hold: null }, focused)
        ? focused
        : null;
    flushSync(() => {
      setStatus('');
      setFailure({ message, invalid, hold, empty });
    });
    describeTimer.current = setTimeout(() => {
      describeTimer.current = null;
      const now = document.activeElement;
      if (field && onForm && unmoved && active !== field && now === active)
        field.focus();
      // (not when the focus has come to a field the message already describes: its focus read the message)
      else if (
        !(now?.getAttribute('aria-describedby') ?? '')
          .split(/\s+/)
          .includes(errorId)
      )
        setStatus(message);
    }, FOCUS_SETTLE_MS);
  };

  // The held field is marked once the focus has left it (it is no longer read as a change of the focused field). The
  // status region is emptied then: the message has been said, and is now read with the field and the message box
  const release = (field: Field) => {
    if (failure?.hold !== field) return;
    setStatus('');
    setFailure(f => (f && f.hold === field ? { ...f, hold: null } : f));
  };

  // A change to a field the failure is about clears the old reason on it (WCAG 3.3.1); the next submit checks the
  // fields again. Empty fields are told field by field, so the other empty field keeps its mark and gets its own text;
  // a refusal of the pair (401, 400) is cleared on both
  const edit = (field: Field) => {
    if (!failure || !covers(failure, field)) return;
    clearTimer();
    setStatus('');
    if (failure.empty && failure.invalid === 'both') {
      const other: Field = field === 'email' ? 'password' : 'email';
      setFailure({
        message: other === 'email' ? t.emailRequired : t.passwordRequired,
        invalid: other,
        hold: null,
        empty: true,
      });
      return;
    }
    setFailure(null);
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    // (a second submit while one is out is ignored, and keeps the message that is shown)
    if (loading) return;
    clearTimer();
    sentFrom.current = document.activeElement;
    // The form checks the fields itself (noValidate) so that the reason is its own text on the field, read with it,
    // not the browser's bubble that a screen reader reads as "invalid entry" only (WCAG W3-2)
    const noEmail = email.trim() === '';
    const noPassword = password === '';
    if (noEmail && noPassword) {
      failFields(t.badRequest, 'both', true);
      return;
    }
    if (noEmail || noPassword) {
      failFields(
        noEmail ? t.emailRequired : t.passwordRequired,
        noEmail ? 'email' : 'password',
        true
      );
      return;
    }
    if (emailRef.current?.validity.typeMismatch) {
      failFields(t.emailFormat, 'email');
      return;
    }
    // A refusal of the fields is told after the request is over: while the form is aria-busy, a screen reader does not
    // read the focus moving to the field
    void run(async (): Promise<string | null> => {
      setStatus('');
      setFailure(null);
      try {
        const response = await fetch('/api/auth/login', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ email, password }),
        });

        if (!response.ok) {
          const message = loginErrorMessage(response.status, t);
          if (response.status === 401 || response.status === 400)
            return message;
          setFailure({ message, invalid: null, hold: null });
          return null;
        }

        // The auth state is read once on mount, so load the signed-in user (sidebar email, role-based navigation) before moving on
        await auth?.refreshAuth();

        // Cookies set by server; go on to where the user was headed (a dashboard path, else the dashboard)
        router.push(safeNextPath(searchParams.get('next')));
        // On success the form stays busy until the next page replaces it, so a second Enter cannot start a second
        // session. If the next page never comes (a refused cookie sends the browser back here), give the form back with
        // a message
        await new Promise<void>(resolve => {
          stuckTimer.current = setTimeout(() => {
            setFailure({ message: t.slowNext, invalid: null, hold: null });
            resolve();
          }, LEAVE_TIMEOUT_MS);
        });
      } catch {
        setFailure({ message: t.failed, invalid: null, hold: null });
      }
      return null;
    }).then(refused => {
      if (refused) failFields(refused, 'both');
    });
  };

  return (
    <form
      onSubmit={handleSubmit}
      noValidate
      aria-busy={loading}
      className="space-y-5"
    >
      {/* Email Field */}
      <div className="space-y-2">
        <label
          htmlFor="email"
          className="flex items-center gap-2 text-sm font-medium text-fg"
        >
          <EnvelopeIcon aria-hidden="true" className="w-4 h-4 text-fg-muted" />
          {t.email}
        </label>
        <div className="relative group">
          <input
            id="email"
            ref={emailRef}
            aria-invalid={marks(failure, 'email') ? true : undefined}
            // the red border shows the field the failure is about at once, also while its ARIA marks are held
            data-invalid={covers(failure, 'email') || undefined}
            aria-describedby={described(failure, 'email') ? errorId : undefined}
            type="email"
            required
            value={email}
            onChange={e => {
              setEmail(e.target.value);
              edit('email');
            }}
            onBlur={() => release('email')}
            maxLength={MAX_EMAIL_LENGTH}
            className="w-full px-4 py-3 bg-panel border border-line-strong rounded-xl text-fg placeholder:text-fg-muted transition-colors duration-200 hover:border-fg-muted focus:outline-2 focus:outline-offset-2 focus:outline-focus data-[invalid=true]:border-danger"
            placeholder="you@example.com"
            readOnly={loading}
            aria-label={t.email}
            autoComplete="email"
            // An address is not prose: without this, Chrome marks parts of it as misspelt and Orca then fails to read the
            // field when the focus comes back to it after a failure (WCAG W3-1, 2026-12-14)
            spellCheck={false}
          />
        </div>
      </div>

      {/* Password Field */}
      <div className="space-y-2">
        <label
          htmlFor="password"
          className="flex items-center gap-2 text-sm font-medium text-fg"
        >
          <KeyIcon aria-hidden="true" className="w-4 h-4 text-fg-muted" />
          {t.password}
        </label>
        <div className="relative group">
          <input
            id="password"
            ref={passwordRef}
            aria-invalid={marks(failure, 'password') ? true : undefined}
            // the red border shows the field the failure is about at once, also while its ARIA marks are held
            data-invalid={covers(failure, 'password') || undefined}
            aria-describedby={
              described(failure, 'password') ? errorId : undefined
            }
            type="password"
            required
            value={password}
            onChange={e => {
              setPassword(e.target.value);
              edit('password');
            }}
            onBlur={() => release('password')}
            maxLength={MAX_PASSWORD_LENGTH}
            className="w-full px-4 py-3 bg-panel border border-line-strong rounded-xl text-fg placeholder:text-fg-muted transition-colors duration-200 hover:border-fg-muted focus:outline-2 focus:outline-offset-2 focus:outline-focus data-[invalid=true]:border-danger"
            placeholder="••••••••"
            readOnly={loading}
            aria-label={t.password}
            autoComplete="current-password"
          />
        </div>
      </div>

      {/* Error Message */}
      {failure && (
        <div
          id={errorId}
          role={failure.invalid ? undefined : 'alert'}
          className="relative overflow-hidden bg-danger-subtle border border-danger/40 text-danger px-4 py-3 rounded-xl"
        >
          <div className="flex items-center gap-2">
            <XCircleIcon aria-hidden="true" className="w-5 h-5 flex-shrink-0" />
            <span className="text-sm">{failure.message}</span>
          </div>
        </div>
      )}

      {/* Says a field failure once when the focus is already on the field (see failFields) */}
      <div role="status" className="sr-only">
        {status}
      </div>

      {/* Submit Button */}
      <button
        type="submit"
        ref={submitRef}
        aria-disabled={loading || undefined}
        className={`relative w-full py-3.5 px-4 rounded-xl font-semibold overflow-hidden transition-colors duration-200 ${
          loading
            ? 'bg-raised text-fg-muted cursor-not-allowed'
            : 'bg-primary text-on-primary hover:bg-primary-hover'
        }`}
        aria-label={loading ? t.submitting : t.submit}
      >
        <span className="relative z-10 flex items-center justify-center gap-2">
          {loading ? (
            <>
              <span
                aria-hidden="true"
                className="h-5 w-5 animate-spin rounded-full border-2 border-current border-t-transparent"
              />
              <span>{t.submitting}</span>
            </>
          ) : (
            <>
              <span>{t.submit}</span>
              <ArrowRightIcon
                aria-hidden="true"
                className="w-5 h-5 transform group-hover:translate-x-1 transition-transform"
              />
            </>
          )}
        </span>
      </button>
    </form>
  );
}
