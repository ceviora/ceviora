'use client';

import { type ReactNode, type RefObject } from 'react';
import { Dialog, DialogPanel, DialogTitle } from '@headlessui/react';
import {
  keepFocusOnEscape,
  useWatchAfterClose,
} from '@/app/lib/a11y/busy-action';
import { useI18n } from '@/app/lib/i18n/I18nProvider';
import { BTN, BTN_DANGER } from '../_shared/ui';

/** A section of the settings screen: an anchor target, a heading, and a body that is not a definition list */
export function Card({
  id,
  title,
  description,
  action,
  children,
}: {
  id: string;
  title: string;
  description?: string;
  /** A button at the right of the heading row */
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section
      id={id}
      aria-labelledby={`${id}-title`}
      className="scroll-mt-4 rounded-lg border border-line bg-panel"
    >
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2 border-b border-line px-4 py-3">
        <div className="min-w-0">
          <h2 id={`${id}-title`} className="text-sm font-semibold text-fg">
            {title}
          </h2>
          {description && (
            <p className="mt-1 text-sm text-fg-muted">{description}</p>
          )}
        </div>
        {action}
      </div>
      <div className="space-y-4 px-4 py-4">{children}</div>
    </section>
  );
}

/**
 * A line that is always in the page (so a screen reader announces what is put into it) and takes no space while
 * empty. Errors are `alert`s, the rest `status`.
 */
export function Notice({
  kind,
  children,
  id,
  testId,
}: {
  kind: 'error' | 'success' | 'info';
  children?: ReactNode;
  id?: string;
  testId?: string;
}) {
  const color =
    kind === 'error'
      ? 'text-danger'
      : kind === 'success'
        ? 'text-success'
        : 'text-fg-muted';
  return (
    <p
      id={id}
      data-testid={testId}
      role={kind === 'error' ? 'alert' : 'status'}
      className={`text-sm empty:hidden ${color}`}
    >
      {children}
    </p>
  );
}

/** A yes / no question before a change that cannot be taken back. The cancel button has the first focus. */
export function ConfirmDialog({
  open,
  title,
  body,
  confirmLabel,
  busyLabel,
  busy,
  onConfirm,
  onClose,
  testId,
  returnRef,
}: {
  open: boolean;
  title: string;
  body: string;
  confirmLabel: string;
  busyLabel: string;
  busy: boolean;
  onConfirm: () => void;
  onClose: () => void;
  testId: string;
  /** The control that opened the question: the focus goes there when the question is gone after the answer */
  returnRef?: RefObject<HTMLElement | null>;
}) {
  const { m } = useI18n();
  // The dialog hands the focus back to the control that opened it; when that is gone with the answer, `returnRef` (or the
  // page heading) takes it (WCAG 2.4.3)
  useWatchAfterClose(open, () => returnRef?.current);
  return (
    <Dialog
      open={open}
      onClose={() => !busy && onClose()}
      // (while the answer is out it does not close: Escape must not take the focus out of it, WCAG 2.4.3)
      {...keepFocusOnEscape(busy)}
      className="relative z-50"
      data-testid={testId}
    >
      <div className="fixed inset-0 bg-scrim" aria-hidden="true" />
      <div className="fixed inset-0 flex items-end justify-center p-4 sm:items-center">
        <DialogPanel className="w-full max-w-md space-y-4 rounded-lg border border-line bg-panel p-5">
          <DialogTitle className="text-base font-semibold text-fg">
            {title}
          </DialogTitle>
          <p className="text-sm text-fg">{body}</p>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              className={BTN}
              aria-disabled={busy || undefined}
              // The first focus (Headless UI puts it on `data-autofocus`; without one it goes to the dialog's container)
              data-autofocus
              onClick={() => {
                // (aria-disabled, not disabled: the focus stays in the dialog while the change is out, WCAG 2.4.3)
                if (!busy) onClose();
              }}
            >
              {m.settings.cancel}
            </button>
            <button
              type="button"
              className={BTN_DANGER}
              aria-disabled={busy || undefined}
              onClick={() => {
                if (!busy) onConfirm();
              }}
            >
              {busy ? busyLabel : confirmLabel}
            </button>
          </div>
        </DialogPanel>
      </div>
    </Dialog>
  );
}

/** Leaves for the sign-in page with a full navigation, so no state of the signed-out session is kept */
export const goToLogin = () => {
  // a full navigation on purpose: the signed-out session leaves no client state behind
  // eslint-disable-next-line @next/next/no-location-assign-relative-destination
  window.location.href = '/login';
};
