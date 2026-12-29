'use client';

import {
  ExclamationTriangleIcon,
  PauseCircleIcon,
} from '@heroicons/react/16/solid';
import { useI18n } from '@/app/lib/i18n/I18nProvider';
import { format } from '@/app/lib/i18n/messages';
import { formatDate, formatDateTime } from '@/app/lib/i18n/format';
import {
  isCovered,
  type ProjectCoverage,
} from '@/app/lib/supply-chain/coverage';

/**
 * One line on whether a project is really being checked: the time of the last check, and, when it is not checked any
 * more (or never was), a warning that says so. The overview, the project list and the project screen use this one, so
 * the same state reads the same everywhere. `null` when an older server sent no coverage.
 */
export function CoverageText({
  coverage,
  withTime = true,
}: {
  coverage: ProjectCoverage | undefined;
  withTime?: boolean;
}) {
  const { m, locale } = useI18n();
  const t = m.projects.coverage;
  if (!coverage) return null;
  const time = formatDateTime(coverage.checkedAt, locale);
  const stopped = coverage.state === 'stopped' ? coverage.stopped : undefined;
  // Taken out on purpose, most likely: said as it is, not as an alarm. A suspended App or a repository that GitHub cannot
  // find may be a surprise
  const calm = stopped?.reason === 'removed' || stopped?.reason === 'off';
  const Icon = calm ? PauseCircleIcon : ExclamationTriangleIcon;
  const deletes = withTime && formatDate(stopped?.deletesAfter, locale);
  const last = withTime && time && (
    <span className="text-fg-muted">{format(t.lastChecked, { time })}</span>
  );
  if (isCovered(coverage)) return last || null;
  return (
    <span
      className="inline-flex flex-wrap items-center gap-x-2 gap-y-0.5"
      data-testid="coverage-warning"
      data-coverage={coverage.state}
    >
      <span
        className={`inline-flex items-center gap-1 font-medium ${calm ? 'text-fg-muted' : 'text-warning'}`}
      >
        <Icon className="size-4 shrink-0" aria-hidden="true" />
        {stopped
          ? t.stopped[stopped.reason].state
          : t.state[coverage.state === 'checked' ? 'never' : coverage.state]}
      </span>
      {deletes ? (
        <span className="text-fg-muted">
          {format(t.deletesAfter, { date: deletes })}
        </span>
      ) : (
        last
      )}
    </span>
  );
}
