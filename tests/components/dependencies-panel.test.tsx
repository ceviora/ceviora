/** The list of checked dependencies on the project screen, and the way to it from the overview. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  act,
  cleanup,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import DependenciesPanel from '@/app/dashboard/projects/DependenciesPanel';
import { readDependencyPage } from '@/app/dashboard/projects/dependencies-api';
import ProjectDetailView from '@/app/dashboard/projects/ProjectDetailView';
import { ProjectOverviewTable } from '@/app/dashboard/ProjectOverviewTable';
import { buildProjectRows } from '@/app/dashboard/inbox/project-rows';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

afterEach(cleanup);

const item = (
  name: string,
  finding: string | null = null,
  ecosystem = 'crates.io'
) => ({
  ecosystem,
  name,
  version: '1.0.0',
  finding,
});
const source = {
  lockfileKind: 'cargo-lock',
  ref: 'main',
  componentCount: 9,
  lastSeenAt: '2026-12-23T16:02:03.138Z',
};
const page = (over: object = {}) => ({
  sources: [source],
  total: 9,
  items: [item('digest'), item('sha2')],
  nextCursor: null,
  ...over,
});
const ok = (data: unknown) => ({ ok: true, status: 200, data });

function show(...answers: unknown[]) {
  const listDependencies = vi.fn();
  for (const a of answers)
    listDependencies.mockReturnValueOnce(Promise.resolve(a));
  const onSettled = vi.fn();
  rtlRender(
    <DependenciesPanel
      projectId="p1"
      api={{ listDependencies } as never}
      onSettled={onSettled}
    />,
    { wrapper: i18nWrapper('ja') }
  );
  return { listDependencies, onSettled };
}

describe('checked dependencies', () => {
  it('is open from the start, with the number, the file and the packages', async () => {
    const { onSettled } = show(ok(page()));
    expect(
      await screen.findByRole('heading', { name: '確かめている依存（9 件）' })
    ).toBeTruthy();
    expect(screen.getByTestId('dependencies-sources').textContent).toMatch(
      /^Cargo\.lock（main）: 9 件/
    );
    expect(
      screen.getAllByTestId('dependency-item').map(e => e.textContent)
    ).toEqual(['digest 1.0.0', 'sha2 1.0.0']);
    await waitFor(() => expect(onSettled).toHaveBeenCalledTimes(1));
  });

  it('marks a compromised and a vulnerable version in words, and names the ecosystem when there are two', async () => {
    show(
      ok(
        page({
          sources: [source, { ...source, lockfileKind: 'pnpm-lock' }],
          items: [item('a', 'malicious'), item('b', 'vulnerable', 'npm')],
        })
      )
    );
    const [a, b] = await screen.findAllByTestId('dependency-item');
    expect(a!.textContent).toContain('侵害されたバージョン');
    expect(b!.textContent).toMatch(/npm.*脆弱なバージョン/);
  });

  it('says that nothing was read, which is not a list of 0', async () => {
    show(ok(page({ sources: [], total: 0, items: [] })));
    expect(
      (await screen.findByTestId('dependencies-never')).textContent
    ).toContain('まだ lockfile を読んでいません');
    expect(screen.getByRole('heading').textContent).toBe('確かめている依存');
  });

  it('says so when the lockfile has no public package', async () => {
    show(
      ok(
        page({
          total: 0,
          items: [],
          sources: [{ ...source, componentCount: 0 }],
        })
      )
    );
    expect(await screen.findByTestId('dependencies-empty')).toBeTruthy();
  });

  it('a failure is not an empty list, and can be read again', async () => {
    const { onSettled } = show({ ok: false, status: 500 }, ok(page()));
    const box = await screen.findByTestId('dependencies-error');
    await waitFor(() => expect(onSettled).toHaveBeenCalled());
    fireEvent.click(within(box).getByRole('button'));
    expect(await screen.findAllByTestId('dependency-item')).toHaveLength(2);
  });

  it('shows more: keeps the rows, moves the focus to the first new one, and says how many came', async () => {
    const { listDependencies } = show(
      ok(page({ nextCursor: 'next' })),
      { ok: false, status: 500 },
      ok(page({ items: [item('typenum')], nextCursor: null }))
    );
    const button = await screen.findByRole('button', {
      name: 'もっと見る（9 件中 2 件を表示）',
    });
    fireEvent.click(button);
    expect(await screen.findByText(/続きを読み込めませんでした/)).toBeTruthy();
    fireEvent.click(button);
    await waitFor(() =>
      expect(screen.getAllByTestId('dependency-item')).toHaveLength(3)
    );
    expect(listDependencies).toHaveBeenLastCalledWith('p1', undefined, 'next');
    expect(document.activeElement?.textContent).toBe('typenum 1.0.0');
    expect(screen.getByText('1 件を追加で読み込みました')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });
});

it('an answer of another shape is an error', () => {
  expect(readDependencyPage(page())).toEqual(page());
  for (const bad of [
    null,
    {},
    page({ total: '9' }),
    page({ items: [{ name: 'a' }] }),
    page({ items: [item('a', 'other')] }),
    page({ sources: [{}] }),
    page({ nextCursor: 1 }),
  ])
    expect(readDependencyPage(bad)).toBeUndefined();
});

it('does not say that the packages are being checked when the project is not covered', async () => {
  const listDependencies = vi.fn().mockResolvedValue(ok(page()));
  rtlRender(
    <DependenciesPanel
      projectId="p1"
      api={{ listDependencies } as never}
      lastRead
    />,
    { wrapper: i18nWrapper('ja') }
  );
  expect(
    await screen.findByRole('heading', { name: '最後に読んだ依存（9 件）' })
  ).toBeTruthy();
  expect(screen.getByTestId('dependencies-panel').textContent).toContain(
    '問題が無いという意味ではありません'
  );
  expect(screen.getByTestId('dependencies-panel').textContent).not.toContain(
    '確かめている'
  );
});

it('the project screen tells the list that the project is not covered', async () => {
  rtlRender(
    <ProjectDetailView
      state="ready"
      project={
        {
          id: 'p1',
          teamId: 't',
          name: 'sample-api',
          slug: 'sample-api',
          createdAt: '2026-11-01T00:00:00Z',
          team: { id: 't', name: 'T' },
          githubRepository: null,
          coverage: { state: 'stale', checkedAt: null, workflowChecked: false },
        } as never
      }
      role="MEMBER"
      onDeleted={vi.fn()}
      findingsApi={
        {
          listProjectFindings: () => new Promise(() => {}),
          acknowledgeFinding: vi.fn(),
        } as never
      }
      dependenciesApi={
        { listDependencies: () => Promise.resolve(ok(page())) } as never
      }
    />,
    { wrapper: i18nWrapper('ja') }
  );
  expect(
    await screen.findByRole('heading', { name: '最後に読んだ依存（9 件）' })
  ).toBeTruthy();
});

it('the scroll region has a name of its own', async () => {
  show(ok(page()));
  expect(
    await screen.findByRole('region', { name: '依存の一覧' })
  ).toBeTruthy();
});

it('a second press of "Show more" while a page is on its way asks once', async () => {
  let finish!: (v: unknown) => void;
  const { listDependencies } = show(
    ok(page({ nextCursor: 'next' })),
    new Promise(resolve => (finish = resolve))
  );
  const button = await screen.findByRole('button');
  fireEvent.click(button);
  fireEvent.click(button);
  expect(listDependencies).toHaveBeenCalledTimes(2);
  await act(async () => finish(ok(page({ items: [item('typenum')] }))));
  expect(screen.getAllByTestId('dependency-item')).toHaveLength(3);
});

it('a page of a list that was replaced meanwhile is dropped', async () => {
  let finish!: (v: unknown) => void;
  const listDependencies = vi
    .fn()
    .mockResolvedValueOnce(ok(page({ nextCursor: 'next' })))
    .mockReturnValueOnce(new Promise(resolve => (finish = resolve)))
    .mockResolvedValueOnce(ok(page({ items: [item('other')] })));
  const api = { listDependencies } as never;
  const view = rtlRender(<DependenciesPanel projectId="p1" api={api} />, {
    wrapper: i18nWrapper('ja'),
  });
  fireEvent.click(await screen.findByRole('button'));
  view.rerender(<DependenciesPanel projectId="p2" api={api} />);
  await screen.findByText('other');
  await act(async () => finish(ok(page({ items: [item('stale')] }))));
  expect(
    screen.getAllByTestId('dependency-item').map(e => e.textContent)
  ).toEqual(['other 1.0.0']);
});

describe('a link to the workflow panel, below the dependencies', () => {
  const scroll = vi.fn();
  let top = 0;
  beforeEach(() => {
    scroll.mockClear();
    top = 0;
    Element.prototype.scrollIntoView = scroll;
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(
      () => ({ top }) as DOMRect
    );
    window.location.hash = '#workflow';
  });
  afterEach(() => {
    vi.restoreAllMocks();
    window.location.hash = '';
  });
  const detail = (findings: unknown[], dependencies: Promise<unknown>) => {
    const listProjectFindings = vi.fn();
    for (const f of findings) listProjectFindings.mockResolvedValueOnce(f);
    rtlRender(
      <ProjectDetailView
        state="ready"
        project={
          {
            id: 'p1',
            teamId: 't',
            name: 'sample-api',
            slug: 'sample-api',
            createdAt: '2026-11-01T00:00:00Z',
            team: { id: 't', name: 'T' },
            githubRepository: { fullName: 'a/sample-api' },
          } as never
        }
        role="MEMBER"
        onDeleted={vi.fn()}
        findingsApi={
          { listProjectFindings, acknowledgeFinding: vi.fn() } as never
        }
        workflowApi={{ getWorkflow: () => new Promise(() => {}) } as never}
        dependenciesApi={{ listDependencies: () => dependencies } as never}
      />,
      { wrapper: i18nWrapper('ja') }
    );
  };
  const findings = ok({
    findings: [],
    truncated: false,
    nextCursor: null,
    limit: 200,
    counts: { malicious: 0, vulnerable: 0 },
  });

  it.each([
    [400, 3], // the list came and pushed the panel down
    [0, 2], // nothing moved
  ])(
    'when the dependencies move it by %s px it has scrolled %s times',
    async (moved, times) => {
      let finish!: (v: unknown) => void;
      detail([findings], new Promise(resolve => (finish = resolve)));
      await waitFor(() => expect(scroll).toHaveBeenCalledTimes(2));
      top = moved;
      await act(async () => finish(ok(page())));
      expect(scroll).toHaveBeenCalledTimes(times);
    }
  );

  it('does not move the page when the reader loads the findings again', async () => {
    detail([{ ok: false, status: 500 }, findings], new Promise(() => {}));
    await waitFor(() => expect(scroll).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole('button', { name: 'もう一度読み込む' }));
    expect(await screen.findByTestId('findings-empty')).toBeTruthy();
    expect(scroll).toHaveBeenCalledTimes(2);
  });
});

describe('the overview', () => {
  const rows = (dependencyCount?: number | null) =>
    buildProjectRows({
      projects: [
        {
          id: 'p1',
          name: 'sample-api',
          ...(dependencyCount === undefined ? {} : { dependencyCount }),
        },
      ],
      byProject: [],
      workflow: [],
      workflowTruncated: false,
    });
  const table = (n?: number | null) =>
    rtlRender(<ProjectOverviewTable rows={rows(n)} />, {
      wrapper: i18nWrapper('ja'),
    });

  it('has a link to the list with its number', () => {
    table(9);
    const links = screen.getAllByRole('link', {
      name: 'sample-api: 読んだ依存の一覧（9 件）',
    });
    for (const l of links)
      expect(l.getAttribute('href')).toBe(
        '/dashboard/projects/p1#dependencies'
      );
    expect(links[0]!.textContent).toBe('一覧（9 件）');
  });

  it.each(['ja', 'en'] as const)(
    'the name of the link has the words that are seen (%s)',
    locale => {
      rtlRender(<ProjectOverviewTable rows={rows(9)} />, {
        wrapper: i18nWrapper(locale),
      });
      const link = document.querySelector('a[href$="#dependencies"]')!;
      expect(link.getAttribute('aria-label')).toContain(link.textContent!);
    }
  );

  it.each([null, undefined])('has no link when there is no number (%s)', n => {
    table(n);
    expect(screen.queryByRole('link', { name: /読んだ依存の一覧/ })).toBeNull();
  });
});
