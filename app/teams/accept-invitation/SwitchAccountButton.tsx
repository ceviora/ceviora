'use client';

import { useState } from 'react';
import { useI18n } from '@/app/lib/i18n/I18nProvider';
import { postLogout } from '@/app/lib/http/logout';
import { INVITATION_PAGE_PATH } from '@/app/lib/teams/invitation-path';

/** Signs out and goes to the login with the way back to this invitation (the link may have been opened with the wrong account). */
export function SwitchAccountButton({ token }: { token: string }) {
  const { m } = useI18n();
  const [leaving, setLeaving] = useState(false);

  async function switchAccount() {
    setLeaving(true);
    await postLogout();
    const back = token
      ? `${INVITATION_PAGE_PATH}?token=${encodeURIComponent(token)}`
      : INVITATION_PAGE_PATH;
    // A full load, not a client navigation: the login page has to be rendered by the server again, with the cookies the
    // logout just cleared (a client navigation would reuse the cached page of the signed-in session)
    window.location.assign(
      new URL(`/login?next=${encodeURIComponent(back)}`, window.location.origin)
        .href
    );
  }

  return (
    <p>
      <button
        type="button"
        className="text-sm text-link underline"
        disabled={leaving}
        onClick={switchAccount}
      >
        {leaving ? m.invitation.signingOut : m.invitation.switchAccount}
      </button>
    </p>
  );
}
