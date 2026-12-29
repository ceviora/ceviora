'use client';

import type { ReactNode } from 'react';
import { ChevronLeftIcon } from '@heroicons/react/16/solid';
import Link from 'next/link';
import { hasRequiredRole } from '@/app/api/_lib/auth/roles';
import { useAuth } from '@/hooks/useAuth';
import { useI18n } from '@/app/lib/i18n/I18nProvider';

/** Who may see an admin screen. Hiding a screen is not authorization: every API checks the role itself. */
export type AdminAccess = 'admin' | 'super';

/** The one role check of the admin screens: `hasRequiredRole` (the same function the APIs use). */
export function canAccess(
  role: string | null | undefined,
  access: AdminAccess
): boolean {
  return hasRequiredRole(role, [access === 'super' ? 'SUPER_ADMIN' : 'ADMIN']);
}

/**
 * Loading while the session is read, a one-line refusal without the role, the screen with it. `bare` renders the
 * children as they are (for a page that has its own layout); otherwise they sit in the admin column with a way back.
 */
export default function Gate({
  access,
  bare = false,
  wide = false,
  children,
}: {
  access: AdminAccess;
  bare?: boolean;
  /** For a page whose main content is a wide table */
  wide?: boolean;
  children: ReactNode;
}) {
  const { user, loading } = useAuth();
  const { m } = useI18n();

  if (loading) {
    return (
      <div className="max-w-3xl p-6">
        <p role="status" className="text-sm text-fg-muted">
          {m.common.loading}
        </p>
      </div>
    );
  }
  if (!canAccess(user?.role, access)) {
    return (
      <div className="max-w-3xl p-6">
        <p role="alert" className="text-sm text-fg-muted">
          {m.common.forbidden}
        </p>
      </div>
    );
  }
  if (bare) return <>{children}</>;
  return (
    <div className={`${wide ? 'max-w-5xl' : 'max-w-3xl'} space-y-6 p-6`}>
      <Link
        href="/dashboard/admin"
        className="inline-flex min-h-6 items-center gap-1 text-sm text-fg-muted underline-offset-2 hover:text-fg hover:underline"
      >
        <ChevronLeftIcon className="size-4" aria-hidden="true" />
        {m.admin.back}
      </Link>
      {children}
    </div>
  );
}
