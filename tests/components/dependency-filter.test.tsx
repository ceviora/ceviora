/** The switch of the dependency list between all, direct, transitive and "not known" packages. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import DependenciesPanel from '@/app/dashboard/projects/DependenciesPanel';
import {
  dependenciesApi,
  readDependencyPage,
} from '@/app/dashboard/projects/dependencies-api';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const item = (name: string, relation: string) => ({
  ecosystem: 'npm',
  name,
  version: '1.0.0',
  finding: null,
  relation,
});
const page = (items: object[], over: object = {}) => ({
  sources: [
    {
      lockfileKind: 'pnpm-lock',
      ref: 'main',
      componentCount: 9,
      lastSeenAt: '2026-12-26T00:00:00.000Z',
      directKnown: true,
    },
  ],
  total: 9,
  relations: { direct: 2, transitive: 7, unknown: 0 },
  items,
  nextCursor: null,
  ...over,
});
const ALL = page([item('a', 'direct'), item('b', 'transitive')]);
const DIRECT = page([item('a', 'direct'), item('d', 'direct')]);

/** Answers are given by the test, so that the time between a choice and its answer can be looked at. */
function show(locale: 'ja' | 'en' = 'ja') {
  const calls: { args: unknown[]; answer: (data: unknown) => Promise<void> }[] =
    [];
  const listDependencies = vi.fn(
    (...args: unknown[]) =>
      new Promise(resolve => {
        calls.push({
          args,
          answer: data =>
            act(async () =>
              resolve(
                data === null
                  ? { ok: false, status: 500 }
                  : { ok: true, status: 200, data }
              )
            ),
        });
      })
  );
  const api = { listDependencies } as never;
  const { rerender } = render(<DependenciesPanel projectId="p1" api={api} />, {
    wrapper: i18nWrapper(locale),
  });
  return Object.assign(calls, {
    openProject: (projectId: string) =>
      rerender(<DependenciesPanel projectId={projectId} api={api} />),
  });
}
const names = () =>
  screen.getAllByTestId('dependency-item').map(e => e.id && e.textContent);
const button = (name: string) => screen.getByRole('button', { name });

describe('the switch', () => {
  it('has the number of each kind that there is, and all of them from the start', async () => {
    const calls = show();
    await calls[0]!.answer(ALL);
    const group = screen.getByRole('group', { name: '表示する依存' });
    expect(
      within(group)
        .getAllByRole('button')
        .map(b => [b.textContent, b.getAttribute('aria-pressed')])
    ).toEqual([
      ['すべて（9）', 'true'],
      ['直接（2）', 'false'],
      ['間接（7）', 'false'],
    ]);
    expect(calls[0]!.args[3]).toBeUndefined();
    // nothing was chosen: no number is read out
    expect(screen.queryByText('すべて: 9 件')).toBeNull();
  });

  it('asks the server for one kind, keeps the old list until it is there, and says the number', async () => {
    const calls = show();
    await calls[0]!.answer(ALL);
    fireEvent.click(button('直接（2）'));
    expect(calls[1]!.args.slice(2)).toEqual([undefined, 'direct']);
    expect(button('直接（2）').getAttribute('aria-pressed')).toBe('true');
    const list = () => screen.getByRole('region', { name: '依存の一覧' });
    expect(names()).toHaveLength(2);
    expect(list().getAttribute('aria-busy')).toBe('true');
    expect(screen.queryByText('直接: 2 件')).toBeNull();

    await calls[1]!.answer(DIRECT);
    expect(names()).toEqual(['a 1.0.0 直接', 'd 1.0.0 直接']);
    expect(list().getAttribute('aria-busy')).toBe('false');
    expect(screen.getByText('直接: 2 件')).toBeTruthy();
    // the heading keeps the number of all that is checked
    expect(
      screen.getByRole('heading', { name: '確かめている依存（9 件）' })
    ).toBeTruthy();
    fireEvent.click(button('直接（2）'));
    expect(calls).toHaveLength(2);
    fireEvent.click(button('すべて（9）'));
    await calls[2]!.answer(ALL);
    expect(names()[1]).toMatch(/^b /);
  });

  it('shows the last choice when an answer of an earlier one comes late', async () => {
    const calls = show();
    await calls[0]!.answer(ALL);
    fireEvent.click(button('直接（2）'));
    fireEvent.click(button('間接（7）'));
    await calls[2]!.answer(page([item('b', 'transitive')]));
    await calls[1]!.answer(DIRECT);
    expect(names()).toEqual(['b 1.0.0 間接']);
  });

  it('"show more" goes on with the kind that is shown, and counts that kind', async () => {
    const calls = show();
    await calls[0]!.answer(ALL);
    fireEvent.click(button('間接（7）'));
    // not while the other list is on its way
    await calls[1]!.answer(
      page([item('b', 'transitive')], { nextCursor: 'next' })
    );
    fireEvent.click(button('もっと見る（7 件中 1 件を表示）'));
    expect(calls[2]!.args.slice(2)).toEqual(['next']);
    await calls[2]!.answer(page([item('c', 'transitive')]));
    expect(names()).toEqual(['b 1.0.0 間接', 'c 1.0.0 間接']);
  });

  it('does not add a page of the old list to the new one', async () => {
    const calls = show();
    await calls[0]!.answer({ ...ALL, nextCursor: 'next' });
    fireEvent.click(button('直接（2）'));
    fireEvent.click(button('もっと見る（9 件中 2 件を表示）'));
    expect(calls).toHaveLength(2);
    await calls[1]!.answer(DIRECT);
    expect(names()).toHaveLength(2);
  });

  it('a failure can be tried again, for the same kind, and the focus is never lost', async () => {
    const calls = show();
    await calls[0]!.answer(ALL);
    button('直接（2）').focus();
    fireEvent.click(button('直接（2）'));
    await calls[1]!.answer(null);
    expect(document.activeElement).toBe(button('直接（2）'));
    // the list of the other kind is not shown under this one
    expect(screen.queryAllByTestId('dependency-item')).toEqual([]);
    button('もう一度読み込む').focus();
    fireEvent.click(button('もう一度読み込む'));
    expect(document.activeElement).toBe(button('直接（2）'));
    expect(calls[2]!.args[3]).toBe('direct');
    await calls[2]!.answer(DIRECT);
    expect(button('直接（2）').getAttribute('aria-pressed')).toBe('true');
    expect(names()).toEqual(['a 1.0.0 直接', 'd 1.0.0 直接']);
    expect(screen.queryByTestId('dependencies-error')).toBeNull();
  });

  it('after a failure nothing more of the other kind is offered, and nothing is said to be loading', async () => {
    const calls = show();
    await calls[0]!.answer({ ...ALL, nextCursor: 'next' });
    expect(screen.getByRole('button', { name: /^もっと見る/ })).toBeTruthy();
    fireEvent.click(button('直接（2）'));
    await calls[1]!.answer(null);
    expect(screen.queryByRole('button', { name: /^もっと見る/ })).toBeNull();
    expect(screen.queryByText('依存の一覧を読み込んでいます')).toBeNull();
  });

  it('never shows the list of one project under another', async () => {
    const calls = show();
    await calls[0]!.answer(ALL);
    calls.openProject('p2');
    expect(screen.queryAllByTestId('dependency-item')).toEqual([]);
    expect(screen.getByTestId('dependencies-loading')).toBeTruthy();
    expect(calls[1]!.args[0]).toBe('p2');
    await calls[1]!.answer(DIRECT);
    expect(names()).toHaveLength(2);
  });

  it('after a failure another kind can be chosen', async () => {
    const calls = show();
    await calls[0]!.answer(ALL);
    fireEvent.click(button('直接（2）'));
    await calls[1]!.answer(null);
    fireEvent.click(button('すべて（9）'));
    expect(screen.queryByTestId('dependencies-error')).toBeNull();
    expect(calls).toHaveLength(3);
    expect(calls[2]!.args[3]).toBeUndefined();
    await calls[2]!.answer(ALL);
    expect(names()).toHaveLength(2);
    expect(screen.getByText('すべて: 9 件')).toBeTruthy();
  });

  it('a "show more" that is on its way does not hold up the one of the kind chosen after it', async () => {
    const calls = show();
    await calls[0]!.answer({ ...ALL, nextCursor: 'old' });
    fireEvent.click(button('もっと見る（9 件中 2 件を表示）'));
    fireEvent.click(button('間接（7）'));
    await calls[2]!.answer(
      page([item('b', 'transitive')], { nextCursor: 'new' })
    );
    fireEvent.click(button('もっと見る（7 件中 1 件を表示）'));
    expect(calls[3]!.args[2]).toBe('new');
    // the late page of the old list changes nothing, and does not end the wait for the new one
    await calls[1]!.answer(page([item('z', 'direct')]));
    expect(names()).toEqual(['b 1.0.0 間接']);
    expect(
      screen.getByRole('button', { name: /読み込んでいます/ })
    ).toBeTruthy();
    await calls[3]!.answer(page([item('c', 'transitive')]));
    expect(names()).toEqual(['b 1.0.0 間接', 'c 1.0.0 間接']);
  });

  it('back to the kind before, ahead of the answer: it is read again, and its number is said when it is there', async () => {
    const calls = show();
    await calls[0]!.answer(ALL);
    fireEvent.click(button('直接（2）'));
    // seen as well, not only read out
    expect(screen.getByText('依存の一覧を読み込んでいます')).toBeTruthy();
    fireEvent.click(button('すべて（9）'));
    const list = () => screen.getByRole('region', { name: '依存の一覧' });
    expect(list().getAttribute('aria-busy')).toBe('true');
    expect(screen.queryByText('すべて: 9 件')).toBeNull();
    await calls[2]!.answer(ALL);
    expect(list().getAttribute('aria-busy')).toBe('false');
    expect(screen.getByText('すべて: 9 件')).toBeTruthy();
    expect(screen.queryByText('依存の一覧を読み込んでいます')).toBeNull();
  });

  it('stays while its kind has become empty, with a way back', async () => {
    const calls = show();
    await calls[0]!.answer(ALL);
    fireEvent.click(button('直接（2）'));
    await calls[1]!.answer(
      page([], { relations: { direct: 0, transitive: 0, unknown: 9 } })
    );
    expect(screen.getByTestId('dependencies-empty').textContent).toBe(
      'この種類の依存はありません。'
    );
    expect(button('直接（0）').getAttribute('aria-pressed')).toBe('true');
    expect(button('すべて（9）')).toBeTruthy();
  });

  it('stays when nothing is left at all', async () => {
    const calls = show();
    await calls[0]!.answer(ALL);
    fireEvent.click(button('直接（2）'));
    await calls[1]!.answer(
      page([], {
        total: 0,
        relations: { direct: 0, transitive: 0, unknown: 0 },
      })
    );
    expect(button('すべて（0）')).toBeTruthy();
  });

  it.each([
    ['only one kind', { direct: 0, transitive: 0, unknown: 9 }],
    ['an older server', undefined],
  ])('is not there for %s', async (_, relations) => {
    const calls = show();
    await calls[0]!.answer({ ...ALL, relations });
    expect(names()).toHaveLength(2);
    expect(screen.queryByTestId('dependencies-filter')).toBeNull();
  });

  it('in English, with packages whose relation is not known', async () => {
    const calls = show('en');
    await calls[0]!.answer({
      ...ALL,
      relations: { direct: 2, transitive: 3, unknown: 4 },
    });
    expect(
      within(screen.getByRole('group', { name: 'Dependencies to show' }))
        .getAllByRole('button')
        .map(b => b.textContent)
    ).toEqual(['All (9)', 'Direct (2)', 'Transitive (3)', 'Not known (4)']);
  });
});

describe('the call', () => {
  it('sends the relation for the first page and only the cursor after it', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(String(url));
      return new Response(JSON.stringify(ALL), {
        headers: { 'content-type': 'application/json' },
      });
    });
    await dependenciesApi.listDependencies('p 1');
    await dependenciesApi.listDependencies('p', undefined, undefined, 'direct');
    await dependenciesApi.listDependencies('p', undefined, 'c', 'direct');
    expect(urls.map(u => u.slice(u.indexOf('/projects/')))).toEqual([
      '/projects/p%201/dependencies',
      '/projects/p/dependencies?relation=direct',
      '/projects/p/dependencies?cursor=c',
    ]);
  });

  it.each([null, {}, { direct: 1 }, { direct: -1, transitive: 0, unknown: 0 }])(
    'numbers of another shape (%j) say nothing, and the list stays',
    relations => {
      const read = readDependencyPage({ ...ALL, relations });
      expect(read!.items).toHaveLength(2);
      expect(read).not.toHaveProperty('relations');
    }
  );
});
