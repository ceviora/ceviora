/**
 * useLoad `reloading`: true from `reload()` until the answer is in the state, and false again whatever the answer was.
 */
import { describe, expect, it } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { useLoad } from '@/app/dashboard/useLoad';
import type { ApiResult } from '@/app/dashboard/_shared/http';

const ok = <T,>(data: T): ApiResult<T> => ({ ok: true, status: 200, data });

describe('useLoad reloading', () => {
  it('is false again after a fetcher that throws', async () => {
    let calls = 0;
    const { result } = renderHook(() =>
      useLoad<string>(async () => {
        calls += 1;
        if (calls > 1) throw new Error('network');
        return ok('x');
      })
    );
    await waitFor(() => expect(result.current.state).toBe('ready'));
    expect(result.current.reloading).toBe(false);
    act(() => result.current.reload());
    expect(result.current.reloading).toBe(true);
    await waitFor(() => expect(result.current.state).toBe('error'));
    expect(result.current.reloading).toBe(false);
  });

  it('is false again after an answer that is not ok', async () => {
    let calls = 0;
    const { result } = renderHook(() =>
      useLoad<string>(async () => {
        calls += 1;
        return calls > 1 ? { ok: false, status: 500 } : ok('x');
      })
    );
    await waitFor(() => expect(result.current.state).toBe('ready'));
    act(() => result.current.reload());
    expect(result.current.reloading).toBe(true);
    await waitFor(() => expect(result.current.state).toBe('error'));
    expect(result.current.reloading).toBe(false);
  });

  it('is false again after an answer that is ok', async () => {
    const { result } = renderHook(() => useLoad(async () => ok('x')));
    await waitFor(() => expect(result.current.state).toBe('ready'));
    act(() => result.current.reload());
    expect(result.current.reloading).toBe(true);
    await waitFor(() => expect(result.current.reloading).toBe(false));
    expect(result.current.state).toBe('ready');
  });
});
