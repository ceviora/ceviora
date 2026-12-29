import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useTeamSelection } from '@/app/dashboard/useTeamSelection';

const ok = <T,>(data: T) => ({ ok: true as const, status: 200, data });
const fail = (status: number) => ({ ok: false as const, status });
const teams = [
  { id: 't1', name: 'One' },
  { id: 't2', name: 'Two' },
];

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>(r => (resolve = r));
  return { promise, resolve };
}

describe('useTeamSelection (CRO-3 / CRO-4)', () => {
  it('選ぶのは preferred（在籍していれば）、そうでなければ最初のチーム', async () => {
    const load = vi.fn(async (id: string) => ok(id));
    const { result } = renderHook(() =>
      useTeamSelection({
        listTeams: async () => ok(teams),
        load,
        preferredTeamId: 't2',
      })
    );
    await waitFor(() => expect(result.current.state).toBe('ready'));
    expect(result.current.data).toBe('t2');

    const other = renderHook(() =>
      useTeamSelection({
        listTeams: async () => ok(teams),
        load,
        preferredTeamId: 'not-a-member',
      })
    );
    await waitFor(() => expect(other.result.current.state).toBe('ready'));
    expect(other.result.current.data).toBe('t1');
  });

  it('チームを切り替えた後に届いた前のチームの応答は捨てる', async () => {
    const slow = deferred<ReturnType<typeof ok<string>>>();
    const load = vi.fn((id: string) =>
      id === 't1' ? slow.promise : Promise.resolve(ok('t2-data'))
    );
    const { result } = renderHook(() =>
      useTeamSelection({ listTeams: async () => ok(teams), load })
    );
    await waitFor(() =>
      expect(load).toHaveBeenCalledWith('t1', expect.anything())
    );
    act(() => result.current.select('t2'));
    await waitFor(() => expect(result.current.data).toBe('t2-data'));
    await act(async () => slow.resolve(ok('t1-late')));
    expect(result.current.data).toBe('t2-data');
    expect(result.current.teamId).toBe('t2');
  });

  it('404 のチームは外して次のチームを選ぶ。全部 404 なら error で止まる（繰り返さない）', async () => {
    const load = vi.fn(async (id: string) =>
      id === 't1' ? fail(404) : ok(id)
    );
    const listTeams = vi.fn(async () => ok(teams));
    const { result } = renderHook(() => useTeamSelection({ listTeams, load }));
    await waitFor(() => expect(result.current.data).toBe('t2'));
    expect(result.current.teams.map(t => t.id)).toEqual(['t2']);

    const allGone = vi.fn(async () => fail(404));
    const lists = vi.fn(async () => ok(teams));
    const gone = renderHook(() =>
      useTeamSelection({ listTeams: lists, load: allGone })
    );
    await waitFor(() => expect(gone.result.current.state).toBe('error'));
    expect(allGone).toHaveBeenCalledTimes(2);
    expect(lists).toHaveBeenCalledTimes(3);
  });

  it('一覧の取得に失敗したら error、retry で読み直す', async () => {
    const listTeams = vi
      .fn()
      .mockResolvedValueOnce(fail(500))
      .mockResolvedValue(ok(teams));
    const { result } = renderHook(() =>
      useTeamSelection({ listTeams, load: async (id: string) => ok(id) })
    );
    await waitFor(() => expect(result.current.state).toBe('error'));
    act(() => result.current.retry());
    await waitFor(() => expect(result.current.state).toBe('ready'));
    expect(result.current.data).toBe('t1');
  });

  it('チームに属さない人は ready で teams が空', async () => {
    const load = vi.fn();
    const { result } = renderHook(() =>
      useTeamSelection({ listTeams: async () => ok([]), load })
    );
    await waitFor(() => expect(result.current.state).toBe('ready'));
    expect(result.current.teams).toEqual([]);
    expect(load).not.toHaveBeenCalled();
  });
});
