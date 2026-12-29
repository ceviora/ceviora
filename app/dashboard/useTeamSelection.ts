'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ApiResult } from './_shared/http';

export type LoadState = 'loading' | 'error' | 'ready';

/** A failed ApiResult re-typed for another payload (only the status and code are carried). */
export const failure = (r: { status: number; code?: string | undefined }) => ({
  ok: false as const,
  status: r.status,
  ...(r.code === undefined ? {} : { code: r.code }),
});
export type Team = { id: string; name: string };

/**
 * The screens that show one team at a time (overview, inbox, vendors): load the user's teams, select one (`preferred`
 * when the user is an active member of it, else the first), then load that team's data with `load`.
 *
 * - A late response for a team that is no longer selected is dropped (each run has its own AbortSignal).
 * - A team that answers 404 (the user left it, or it is gone) is dropped from the list and the next one is selected;
 *   when every team the list offers has answered 404, the state is 'error' (no loop).
 * - `reload` loads the selected team again; `retry` also shows the loading state.
 */
export function useTeamSelection<T>({
  listTeams,
  load,
  preferredTeamId = null,
}: {
  listTeams: (signal: AbortSignal) => Promise<ApiResult<Team[]>>;
  /** Loads the selected team. A 404 means the team is gone for this user. */
  load: (teamId: string, signal: AbortSignal) => Promise<ApiResult<T>>;
  preferredTeamId?: string | null;
}) {
  const [state, setState] = useState<LoadState>('loading');
  const [teams, setTeams] = useState<Team[]>([]);
  const [teamId, setTeamId] = useState<string | null>(null);
  const [data, setData] = useState<T | null>(null);
  const [attempt, setAttempt] = useState(0);
  const gone = useRef(new Set<string>());
  // The callers pass new functions on every render: keep the latest without re-running the effect for it
  const latest = useRef({ listTeams, load, preferredTeamId });
  useEffect(() => {
    latest.current = { listTeams, load, preferredTeamId };
  });

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    (async () => {
      const {
        listTeams: listFn,
        load: loadFn,
        preferredTeamId: preferred,
      } = latest.current;
      if (!teamId) {
        const list = await listFn(signal);
        if (signal.aborted) return;
        if (!list.ok) return setState('error');
        const usable = list.data.filter(t => !gone.current.has(t.id));
        setTeams(usable);
        if (usable.length === 0 && list.data.length > 0)
          return setState('error');
        const id =
          usable.find(t => t.id === preferred)?.id ?? usable[0]?.id ?? null;
        if (!id) return setState('ready');
        setTeamId(id);
        return; // the effect runs again with the team selected
      }
      const result = await loadFn(teamId, signal);
      if (signal.aborted) return;
      if (!result.ok) {
        if (result.status === 404) {
          gone.current.add(teamId);
          setTeamId(null);
          return;
        }
        return setState('error');
      }
      setData(result.data);
      setState('ready');
    })().catch(() => {
      if (!signal.aborted) setState('error');
    });
    return () => controller.abort();
  }, [teamId, attempt]);

  const reload = useCallback(() => setAttempt(n => n + 1), []);

  return {
    state,
    teams,
    teamId,
    data,
    select: (id: string) => {
      setState('loading');
      setTeamId(id);
    },
    reload,
    retry: () => {
      setState('loading');
      reload();
    },
  };
}
