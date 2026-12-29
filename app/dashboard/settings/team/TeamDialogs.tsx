'use client';

import { useId, useState } from 'react';
import { Dialog, DialogPanel, DialogTitle } from '@headlessui/react';
import { keepFocusOnEscape } from '@/app/lib/a11y/busy-action';
import { useI18n } from '@/app/lib/i18n/I18nProvider';
import { format } from '@/app/lib/i18n/messages';
import { BTN, BTN_DANGER, INPUT, LABEL } from '../../_shared/ui';
import type { MemberItem } from './model';

export type PendingDialog =
  { type: 'remove'; member: MemberItem; self: boolean } | { type: 'delete' };

export interface Notice {
  kind: 'ok' | 'error';
  text: string;
}

function Frame({
  open,
  title,
  busy,
  onClose,
  children,
}: {
  open: boolean;
  title: string;
  busy: boolean;
  onClose: () => void;
  children: React.ReactNode;
}) {
  return (
    <Dialog
      open={open}
      onClose={() => !busy && onClose()}
      // (while the answer is out it does not close: Escape must not take the focus out of it, WCAG 2.4.3)
      {...keepFocusOnEscape(busy)}
      className="relative z-50"
    >
      <div className="fixed inset-0 bg-scrim" aria-hidden="true" />
      <div className="fixed inset-0 flex items-end justify-center p-4 sm:items-center">
        <DialogPanel className="w-full max-w-md space-y-4 rounded-lg border border-line bg-panel p-5">
          <DialogTitle className="text-base font-semibold text-fg">
            {title}
          </DialogTitle>
          {children}
        </DialogPanel>
      </div>
    </Dialog>
  );
}

/**
 * The confirmation of removing a member / leaving, and of deleting the team (the name must be typed). The refusal of
 * the API is shown inside the dialog, which stays open. Cancel has the initial focus (the safe choice).
 */
export default function TeamDialogs({
  dialog,
  teamName,
  busy,
  error,
  onClose,
  onConfirmRemove,
  onConfirmDelete,
}: {
  dialog: PendingDialog | null;
  teamName: string;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onConfirmRemove: (member: MemberItem) => void;
  onConfirmDelete: () => void;
}) {
  const { m } = useI18n();
  const t = m.teamSettings;

  // While the answer is out the buttons are aria-disabled (not disabled): the focus stays in the dialog (WCAG 2.4.3)
  const remove = dialog?.type === 'remove' ? dialog : null;
  const del = dialog?.type === 'delete' ? dialog : null;

  const errorBlock = error && (
    <p role="alert" className="text-sm text-danger">
      {error}
    </p>
  );
  const cancel = (
    <button
      type="button"
      onClick={() => {
        if (!busy) onClose();
      }}
      aria-disabled={busy || undefined}
      data-autofocus
      className={BTN}
    >
      {t.cancel}
    </button>
  );

  return (
    <>
      <Dialog
        open={remove !== null}
        onClose={() => !busy && onClose()}
        {...keepFocusOnEscape(busy)}
        className="relative z-50"
      >
        <div className="fixed inset-0 bg-scrim" aria-hidden="true" />
        <div className="fixed inset-0 flex items-end justify-center p-4 sm:items-center">
          <DialogPanel className="w-full max-w-md space-y-4 rounded-lg border border-line bg-panel p-5">
            <DialogTitle className="text-base font-semibold text-fg">
              {remove?.self ? t.leaveTitle : t.removeTitle}
            </DialogTitle>
            <p className="text-sm text-fg">
              {remove?.self
                ? format(t.leaveBody, { team: teamName })
                : format(t.removeBody, {
                    name: remove?.member.name ?? remove?.member.email ?? '',
                    email: remove?.member.email ?? '',
                    team: teamName,
                  })}
            </p>
            {errorBlock}
            <div className="flex flex-wrap justify-end gap-2">
              {cancel}
              <button
                type="button"
                aria-disabled={busy || undefined}
                onClick={() => {
                  if (!busy && remove) onConfirmRemove(remove.member);
                }}
                className={BTN_DANGER}
              >
                {remove?.self ? t.leaveConfirm : t.removeConfirm}
              </button>
            </div>
          </DialogPanel>
        </div>
      </Dialog>

      <Frame
        open={del !== null}
        title={t.deleteTitle}
        busy={busy}
        onClose={onClose}
      >
        <DeleteForm
          teamName={teamName}
          busy={busy}
          error={error}
          onClose={onClose}
          onConfirm={onConfirmDelete}
        />
      </Frame>
    </>
  );
}

/** Mounted only while the dialog is open, so the typed name is gone when it closes */
function DeleteForm({
  teamName,
  busy,
  error,
  onClose,
  onConfirm,
}: {
  teamName: string;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const { m } = useI18n();
  const t = m.teamSettings;
  const id = useId();
  const [typed, setTyped] = useState('');
  return (
    <>
      <p className="text-sm text-fg">
        {format(t.deleteBody, { team: teamName })}
      </p>
      <div>
        <label htmlFor={`${id}-confirm`} className={LABEL}>
          {format(t.deleteConfirmLabel, { team: teamName })}
        </label>
        <input
          id={`${id}-confirm`}
          value={typed}
          onChange={e => setTyped(e.target.value)}
          autoComplete="off"
          spellCheck={false}
          aria-describedby={error ? `${id}-err` : undefined}
          className={`${INPUT} mt-1`}
        />
      </div>
      {error && (
        <p id={`${id}-err`} role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <button
          type="button"
          onClick={() => {
            if (!busy) onClose();
          }}
          aria-disabled={busy || undefined}
          data-autofocus
          className={BTN}
        >
          {t.cancel}
        </button>
        <button
          type="button"
          disabled={typed !== teamName}
          aria-disabled={busy || undefined}
          onClick={() => {
            if (!busy) onConfirm();
          }}
          className={BTN_DANGER}
        >
          {busy ? t.deleting : t.deleteConfirm}
        </button>
      </div>
    </>
  );
}
