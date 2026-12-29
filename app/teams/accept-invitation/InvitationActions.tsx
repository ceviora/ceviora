'use client';

import { useRef, useState } from 'react';
import Link from 'next/link';
import { useBusyAction, type PressSource } from '@/app/lib/a11y/busy-action';
import { useI18n } from '@/app/lib/i18n/I18nProvider';
import { format } from '@/app/lib/i18n/messages';
import { call, isObject, JSON_HEADERS } from '@/app/dashboard/_shared/http';
import { BTN, BTN_PRIMARY } from '@/app/dashboard/_shared/ui';
import { INVITATION_PAGE_PATH } from '@/app/lib/teams/invitation-path';
import { SwitchAccountButton } from './SwitchAccountButton';

type Phase = 'idle' | 'accepted' | 'declined';

/**
 * What the invitation page offers: `ready` accepts or declines, `unverified` only declines (declining needs no verified
 * email), `unusable` neither. Every mode has a way to sign in as another account (the link may have been opened with
 * the wrong one). The POST is the only thing that changes anything (opening the link does not). The token goes in the
 * request body, never in the URL of the call, and is taken out of the address bar once the invitation is answered.
 */
export type InvitationActionsProps =
  | { mode: 'ready'; token: string; teamName: string }
  | { mode: 'unverified' | 'unusable'; token: string };

export function InvitationActions(props: InvitationActionsProps) {
  const { token, mode } = props;
  // (only an invitation that can be accepted has a team name to show)
  const teamName = props.mode === 'ready' ? props.teamName : '';
  const { m } = useI18n();
  const t = m.invitation;
  const [phase, setPhase] = useState<Phase>('idle');
  const [error, setError] = useState<string | null>(null);
  const resultRef = useRef<HTMLParagraphElement>(null);
  // While the answer is out the buttons stay focusable (aria-disabled, not disabled): a disabled button drops the focus
  // to the page. After a failure the focus is back on the button that was pressed, and after an answer the buttons are
  // gone and the result takes it (WCAG 2.4.3). One answer at a time
  const { busy: working, run } = useBusyAction({ fallbackRef: resultRef });
  // Which answer is out: only the button that was pressed says it is sending (the other one is just unavailable)
  const [pending, setPending] = useState<'accept' | 'decline' | null>(null);

  // Once the invitation is answered (done, or found unusable) the token is of no use: out of the address bar, so it is not
  // left in the history, a bookmark or a shared screenshot. Before that the page keeps its address (a language switch or
  // a reload renders it again from the link). replaceState replaces the current history entry.
  function dropTokenFromAddress() {
    try {
      if (window.location.search.includes('token='))
        window.history.replaceState(null, '', INVITATION_PAGE_PATH);
    } catch {
      /* the address stays as it is */
    }
  }

  function respond(action: 'accept' | 'decline', source: PressSource) {
    void run(async () => {
      setError(null);
      setPending(action);
      const result = await call(
        `/api/teams/invitations/${action}`,
        {
          method: 'POST',
          headers: JSON_HEADERS,
          body: JSON.stringify({ token }),
        },
        body =>
          isObject(body) && typeof body['teamId'] === 'string'
            ? true
            : undefined
      );
      setPending(null);
      if (result.ok || result.status === 404) dropTokenFromAddress();
      if (result.ok) {
        setPhase(action === 'accept' ? 'accepted' : 'declined');
        return;
      }
      // 404: the invitation stopped being usable meanwhile (cancelled, expired): say the same as the page does
      setError(
        result.status === 404
          ? t.unusableHint
          : result.status === 403 && result.code === 'EMAIL_NOT_VERIFIED'
            ? t.unverifiedHint
            : result.status === 429
              ? t.tooMany
              : t.failed
      );
    }, source);
  }

  if (phase === 'accepted' || phase === 'declined') {
    return (
      // `data-answered`: the page hides what it said before the answer (the invitation and its expiry), which is no
      // longer true
      <div data-answered className="space-y-4">
        {/* It takes the focus: the focus ring shows where it is (WCAG 2.4.7), as the vendors' saved status does */}
        <p
          ref={resultRef}
          tabIndex={-1}
          role="status"
          className="text-sm text-fg"
        >
          {phase === 'accepted'
            ? format(t.accepted, { team: teamName })
            : t.declined}
        </p>
        <Link href="/dashboard" className={BTN_PRIMARY}>
          {t.goDashboard}
        </Link>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {mode !== 'unusable' ? (
        <div className="flex flex-wrap gap-3">
          {mode === 'ready' ? (
            <button
              type="button"
              className={BTN_PRIMARY}
              aria-disabled={working || undefined}
              onClick={e => respond('accept', e)}
            >
              {working && pending === 'accept' ? t.working : t.accept}
            </button>
          ) : null}
          <button
            type="button"
            className={BTN}
            aria-disabled={working || undefined}
            onClick={e => respond('decline', e)}
          >
            {working && pending === 'decline' ? t.working : t.decline}
          </button>
        </div>
      ) : (
        <Link href="/dashboard" className={BTN_PRIMARY}>
          {t.goDashboard}
        </Link>
      )}
      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}
      <SwitchAccountButton token={token} />
    </div>
  );
}
