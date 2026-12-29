'use client';

import { useId } from 'react';
import { useI18n } from '@/app/lib/i18n/I18nProvider';
import { LoadError, RowsSkeleton } from './_shared/shared';
import { TeamSettingsLink } from './_shared/TeamSettingsLink';
import { INPUT, PANEL } from './_shared/ui';
import type { LoadState, Team } from './useTeamSelection';

/**
 * The frame of a screen that shows one team at a time: the title, the team picker (with more than one team), and the
 * loading / failed / no-team states. `children` is rendered only when the data of the selected team is ready.
 */
export function TeamScreenFrame({
  title,
  description,
  loadingLabel,
  noTeamsText,
  testId,
  state,
  teams,
  teamId,
  onTeamChange,
  onRetry,
  width = 'max-w-screen-2xl',
  children,
}: {
  title: string;
  description?: string;
  loadingLabel: string;
  noTeamsText: string;
  testId: string;
  state: LoadState;
  teams: Team[];
  teamId: string | null;
  onTeamChange: (id: string) => void;
  onRetry: () => void;
  width?: string;
  children: React.ReactNode;
}) {
  const { m } = useI18n();
  const ids = useId();
  return (
    <div className={`w-full ${width} space-y-5 px-4 py-4 lg:px-6 lg:py-6`}>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div>
          <h1 className="text-xl font-semibold text-fg">{title}</h1>
          {description && (
            <p className="mt-1 text-sm text-fg-muted">{description}</p>
          )}
        </div>
        {teams.length > 1 && (
          <div className="flex items-center gap-2">
            <label htmlFor={`${ids}-team`} className="text-sm text-fg-muted">
              {m.common.team}
            </label>
            <select
              id={`${ids}-team`}
              className={`${INPUT} w-auto`}
              value={teamId ?? ''}
              onChange={e => onTeamChange(e.target.value)}
            >
              {teams.map(team => (
                <option key={team.id} value={team.id}>
                  {team.name}
                </option>
              ))}
            </select>
          </div>
        )}
      </div>

      {state === 'loading' && (
        <RowsSkeleton label={loadingLabel} testId={`${testId}-loading`} />
      )}
      {state === 'error' && (
        <LoadError onRetry={onRetry} testId={`${testId}-error`} />
      )}
      {state === 'ready' && teams.length === 0 && (
        <p
          data-testid="no-teams"
          className={`${PANEL} py-4 text-sm text-fg-muted`}
        >
          {noTeamsText} <TeamSettingsLink />
        </p>
      )}
      {state === 'ready' && teams.length > 0 && children}
    </div>
  );
}
