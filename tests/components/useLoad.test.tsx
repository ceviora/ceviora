/**
 * useLoad: loading → ready / error, `status` of a failed load, `mutate`, and a response that arrives late is dropped.
 */
import { describe, expect, it } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { useLoad } from '@/app/dashboard/useLoad';
import type { ApiResult } from '@/app/dashboard/_shared/http';

const ok = <T,>(data: T): ApiResult<T> => ({ ok: true, status: 200, data });

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const settle = () =>
  act(async () => {
    await new Promise(r => setTimeout(r, 20));
  });

describe('useLoad', () => {
  it('goes from loading to ready with the data', async () => {
    const { result } = renderHook(() => useLoad(async () => ok('x')));
    expect(result.current.state).toBe('loading');
    await waitFor(() => expect(result.current.state).toBe('ready'));
    expect(result.current.data).toBe('x');
    expect(result.current.status).toBeNull();
  });

  it('keeps the status of a failed load', async () => {
    const { result } = renderHook(() =>
      useLoad<string>(async () => ({ ok: false, status: 404 }))
    );
    await waitFor(() => expect(result.current.state).toBe('error'));
    expect(result.current.status).toBe(404);
  });

  it('a rejected fetcher is an error without a status', async () => {
    let first = true;
    const { result } = renderHook(() =>
      useLoad<string>(async () => {
        if (first) {
          first = false;
          return { ok: false, status: 500 };
        }
        throw new Error('network');
      })
    );
    await waitFor(() => expect(result.current.status).toBe(500));
    act(() => result.current.reload());
    await waitFor(() => expect(result.current.status).toBeNull());
    expect(result.current.state).toBe('error');
  });

  it('a reject after unmount changes nothing', async () => {
    const pending = deferred<ApiResult<string>>();
    const { result, unmount } = renderHook(() =>
      useLoad<string>(() => pending.promise)
    );
    unmount();
    pending.reject(new Error('late'));
    await settle();
    expect(result.current.state).toBe('loading');
    expect(result.current.status).toBeNull();
  });

  it('a reject of an earlier run is dropped when the deps changed', async () => {
    const first = deferred<ApiResult<string>>();
    const { result, rerender } = renderHook(
      ({ id }) =>
        useLoad(
          () => (id === 'a' ? first.promise : new Promise(() => {})),
          [id]
        ),
      { initialProps: { id: 'a' } }
    );
    rerender({ id: 'b' });
    first.reject(new Error('late'));
    await settle();
    expect(result.current.state).toBe('loading');
  });

  it('a response of an earlier run is dropped when the deps changed', async () => {
    const first = deferred<ApiResult<string>>();
    const { result, rerender } = renderHook(
      ({ id }) =>
        useLoad(
          () => (id === 'a' ? first.promise : Promise.resolve(ok('b'))),
          [id]
        ),
      { initialProps: { id: 'a' } }
    );
    rerender({ id: 'b' });
    await waitFor(() => expect(result.current.data).toBe('b'));
    first.resolve(ok('a'));
    await settle();
    expect(result.current.data).toBe('b');
  });

  it('mutate replaces the data and clears an error; keepState leaves the state', async () => {
    const { result } = renderHook(() =>
      useLoad<string[]>(async () => ({ ok: false, status: 500 }))
    );
    await waitFor(() => expect(result.current.state).toBe('error'));
    act(() => result.current.mutate(() => ['a'], { keepState: true }));
    expect(result.current.data).toEqual(['a']);
    expect(result.current.state).toBe('error');
    expect(result.current.status).toBe(500);
    act(() => result.current.mutate(list => [...(list ?? []), 'b']));
    expect(result.current.data).toEqual(['a', 'b']);
    expect(result.current.state).toBe('ready');
    expect(result.current.status).toBeNull();
  });
});
