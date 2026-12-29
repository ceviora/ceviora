'use client';

import {
  ExclamationTriangleIcon,
  InformationCircleIcon,
} from '@heroicons/react/24/outline';
import { useDemoMode } from '@/app/lib/demo-mode-context';
import { useI18n } from '@/app/lib/i18n/I18nProvider';
import type { InboxData } from './inbox/useInbox';

/**
 * What does not run in this environment, said above the overview and the inbox whether or not they are empty: without it
 * "nothing arrived" reads as "nothing happened". A project whose dependencies are not checked says so in its own row
 * (coverage.ts), so that is not repeated here.
 */
export function StoppedNotice({
  data,
}: {
  data: Pick<InboxData, 'noticesOff' | 'vendorWatchOff'>;
}) {
  const { m } = useI18n();
  const demo = useDemoMode();
  const t = m.inbox.off;
  const rows = [
    ...(data.noticesOff ? [['notices', t.notices] as const] : []),
    ...(data.vendorWatchOff ? [['vendors', t.vendors] as const] : []),
  ];
  if (rows.length === 0) return null;
  // The sample-data demo: what is off is on purpose, so say that calmly instead of warning (app/lib/demo-mode.ts)
  if (demo)
    return (
      <section
        aria-label={t.demo.title}
        data-testid="demo-notice"
        className="flex items-start gap-3 rounded-lg border border-line bg-raised px-4 py-3"
      >
        <InformationCircleIcon
          className="mt-0.5 size-5 shrink-0 text-fg-muted"
          aria-hidden="true"
        />
        <div className="min-w-0 flex-1 space-y-1 text-sm text-fg">
          <p className="font-medium">{t.demo.title}</p>
          <p>{t.demo.body}</p>
        </div>
      </section>
    );
  return (
    <section
      aria-label={t.title}
      data-testid="stopped-notice"
      className="flex items-start gap-3 rounded-lg border border-warning/50 bg-warning-subtle px-4 py-3"
    >
      <ExclamationTriangleIcon
        className="mt-0.5 size-5 shrink-0 text-warning"
        aria-hidden="true"
      />
      <div className="min-w-0 flex-1 space-y-1 text-sm text-fg">
        <p className="font-medium">{t.title}</p>
        <ul className="space-y-1">
          {rows.map(([key, text]) => (
            <li key={key} data-testid={`stopped-${key}`}>
              {text}
            </li>
          ))}
        </ul>
        <p>
          {t.operator}
          {data.vendorWatchOff && ` ${t.operatorSources}`}
        </p>
      </div>
    </section>
  );
}
