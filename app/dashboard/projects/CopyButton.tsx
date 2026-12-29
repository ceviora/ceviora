'use client';

import { useEffect, useRef, useState } from 'react';
import { CheckIcon, ClipboardDocumentIcon } from '@heroicons/react/16/solid';
import { useI18n } from '@/app/lib/i18n/I18nProvider';
import { BTN } from '../_shared/ui';

/**
 * Copies `text` and says so. The label changes for two seconds and a polite live region announces it; a failed copy
 * (no clipboard permission) says so instead of pretending.
 */
export function CopyButton({
  text,
  label,
  describedBy,
  autoFocus = false,
}: {
  text: string;
  label?: string;
  describedBy?: string;
  autoFocus?: boolean;
}) {
  const { m } = useI18n();
  const [state, setState] = useState<'idle' | 'done' | 'failed'>('idle');
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    []
  );

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setState('done');
    } catch {
      setState('failed');
    }
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setState('idle'), 2000);
  }

  return (
    <>
      <button
        type="button"
        onClick={copy}
        aria-describedby={describedBy}
        data-autofocus={autoFocus ? '' : undefined}
        className={BTN}
      >
        {state === 'done' ? (
          <CheckIcon className="size-4 text-success" aria-hidden="true" />
        ) : (
          <ClipboardDocumentIcon className="size-4" aria-hidden="true" />
        )}
        {state === 'done' ? m.projects.copied : (label ?? m.projects.copy)}
      </button>
      <span role="status" className="sr-only">
        {state === 'done' && m.projects.copiedAnnounce}
        {state === 'failed' && m.projects.copyFailedAnnounce}
      </span>
      {state === 'failed' && (
        <span className="text-sm text-danger">{m.projects.copyFailed}</span>
      )}
    </>
  );
}
