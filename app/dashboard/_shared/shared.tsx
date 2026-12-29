'use client';

import { ExclamationTriangleIcon } from '@heroicons/react/16/solid';
import { watchFocusLoss } from '@/app/lib/a11y/busy-action';
import { useI18n } from '@/app/lib/i18n/I18nProvider';
import { format } from '@/app/lib/i18n/messages';
import { BTN, PANEL } from './ui';

/** Fixed-height placeholder rows, so the content that replaces them does not move the page */
export function RowsSkeleton({
  rows = 3,
  label,
  testId,
}: {
  rows?: number;
  label: string;
  testId: string;
}) {
  return (
    <div role="status" aria-busy="true" data-testid={testId}>
      <span className="sr-only">{label}</span>
      <div className={`${PANEL} divide-y divide-line`} aria-hidden="true">
        {Array.from({ length: rows }, (_, i) => (
          <div key={i} className="h-16 px-4 py-3">
            <div className="h-4 w-1/3 rounded bg-raised motion-safe:animate-pulse" />
            <div className="mt-2 h-3 w-1/4 rounded bg-raised motion-safe:animate-pulse" />
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * A failed load. Says only that it failed (the cause is in the server log) and offers a retry.
 *
 * Retry shows the loading state, and this box (with the button) goes: the focus would drop to the page and stay there
 * after the data came (WCAG 2.4.3). When the button has the focus as it is pressed, the focus is watched for a while and,
 * when it is lost, goes to `focusFallback` (a control that is there while loading and after), else to the heading of
 * the section this box is in (`section[aria-labelledby]`), else to the page heading.
 */
export function LoadError({
  message,
  onRetry,
  testId,
  focusFallback,
}: {
  message?: string;
  onRetry?: () => void;
  testId: string;
  /** Where the focus goes after Retry, when it is better than the heading */
  focusFallback?: () => HTMLElement | null;
}) {
  const { m } = useI18n();
  return (
    <div
      role="alert"
      data-testid={testId}
      className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-warning/50 bg-warning-subtle px-4 py-3"
    >
      <ExclamationTriangleIcon
        className="size-5 shrink-0 text-warning"
        aria-hidden="true"
      />
      <p className="min-w-0 flex-1 text-sm text-fg">
        {format(m.common.loadFailedHint, {
          message: message ?? m.common.loadFailed,
        })}
      </p>
      {onRetry && (
        <button
          type="button"
          onClick={event => {
            const button = event.currentTarget;
            if (document.activeElement === button) {
              const labelledBy = button
                .closest('section[aria-labelledby]')
                ?.getAttribute('aria-labelledby')
                ?.split(/\s+/)[0];
              const heading = labelledBy
                ? document.getElementById(labelledBy)
                : null;
              watchFocusLoss(null, () => focusFallback?.() ?? heading);
            }
            onRetry();
          }}
          className={BTN}
        >
          {m.common.retry}
        </button>
      )}
    </div>
  );
}
