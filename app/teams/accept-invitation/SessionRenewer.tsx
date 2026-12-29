'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useI18n } from '@/app/lib/i18n/I18nProvider';
import { sessionFetch } from '@/app/lib/http/session-fetch';
import { BTN, BTN_PRIMARY } from '@/app/dashboard/_shared/ui';

/** How long the page may stay on the renewer after `router.refresh()` before it says the check did not finish. */
export const RENEW_TIMEOUT_MS = 5000;

/**
 * The page found no valid access token (none, or an expired one). The server cannot renew a session while rendering, so
 * an authenticated call does: it renews the session, and the page is rendered again with the new cookie; when there is
 * no session to renew it sends the tab to the login page with the way back to this link (`/login?next=`). When the call
 * fails for another reason (the server is down, the network is gone) it says so, with a way to try again or to sign in.
 */
export function SessionRenewer() {
  const { m } = useI18n();
  const router = useRouter();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    sessionFetch('/api/auth/me', { credentials: 'same-origin' })
      .then(response => {
        if (!live) return;
        // (a session that is over is already on its way to the login page: the message is only seen for a moment)
        if (response.ok) {
          router.refresh();
          // The renewed session should replace this component with the page; if it is still here, say so
          timer = setTimeout(() => {
            if (live) setFailed(true);
          }, RENEW_TIMEOUT_MS);
        } else setFailed(true);
      })
      .catch(() => {
        if (live) setFailed(true);
      });
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [router]);
  if (failed) {
    return (
      <div className="space-y-4">
        <p role="alert" className="text-sm text-danger">
          {m.invitation.renewFailed}
        </p>
        <div className="flex flex-wrap gap-3">
          <button
            type="button"
            className={BTN}
            onClick={() => window.location.reload()}
          >
            {m.invitation.reload}
          </button>
          <a
            href={`/login?next=${encodeURIComponent(
              `${window.location.pathname}${window.location.search}`
            )}`}
            className={BTN_PRIMARY}
          >
            {m.invitation.signIn}
          </a>
        </div>
      </div>
    );
  }
  return (
    <p role="status" className="text-sm text-fg-muted">
      {m.invitation.renewing}
    </p>
  );
}
