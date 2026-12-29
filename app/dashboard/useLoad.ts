'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ApiResult } from './_shared/http';
import type { LoadState } from './useTeamSelection';

/**
 * Loads one resource: `loading` → `ready` / `error`. A late response after the screen is gone (or after a newer load
 * started) is dropped through its AbortSignal. `reload` loads again and keeps showing the data; `retry` shows the
 * loading state first. `status` is the HTTP status of a failed load (so a screen can tell 404 from the rest), and
 * `mutate` replaces the data after a change the screen made itself (and clears an error, unless `keepState`). `deps` are the inputs the
 * fetcher reads: a load starts again when one of them changes.
 */
export function useLoad<T>(
  fetcher: (signal: AbortSignal) => Promise<ApiResult<T>>,
  deps: readonly unknown[] = []
) {
  const [state, setState] = useState<LoadState>('loading');
  const [data, setData] = useState<T | null>(null);
  const [status, setStatus] = useState<number | null>(null);
  const [attempt, setAttempt] = useState(0);
  // True from `reload()` until its answer is in the state (a screen that locks its buttons meanwhile reads it)
  const [reloading, setReloading] = useState(false);
  // The caller passes a new function on every render: keep the latest without re-running the effect for it
  const latest = useRef(fetcher);
  useEffect(() => {
    latest.current = fetcher;
  });

  useEffect(() => {
    const controller = new AbortController();
    (async () => {
      const result = await latest.current(controller.signal);
      if (controller.signal.aborted) return;
      setReloading(false);
      if (!result.ok) {
        setStatus(result.status);
        return setState('error');
      }
      setData(result.data);
      setStatus(null);
      setState('ready');
    })().catch(() => {
      if (controller.signal.aborted) return;
      setReloading(false);
      setStatus(null);
      setState('error');
    });
    return () => controller.abort();
    // `deps` is the caller's list of inputs; the fetcher itself is read through `latest`
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt, ...deps]);

  const reload = useCallback(() => {
    setReloading(true);
    setAttempt(n => n + 1);
  }, []);
  const retry = useCallback(() => {
    setState('loading');
    setAttempt(n => n + 1);
  }, []);

  const mutate = useCallback(
    (
      update: (current: T | null) => T,
      options: { keepState?: boolean } = {}
    ) => {
      setData(update);
      if (options.keepState) return;
      setStatus(null);
      setState('ready');
    },
    []
  );

  return { state, data, status, retry, reload, reloading, mutate };
}
