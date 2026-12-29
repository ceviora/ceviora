/** Direct, transitive or unknown (ADR-0033 section 1) on the screens: the dependency list and the finding cards. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import DependenciesPanel from '@/app/dashboard/projects/DependenciesPanel';
import { readDependencyPage } from '@/app/dashboard/projects/dependencies-api';
import { InboxList } from '@/app/dashboard/inbox/InboxList';
import { groupItems } from '@/app/dashboard/inbox/grouping';
import { buildInbox, type FindingItem } from '@/app/dashboard/inbox/model';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

afterEach(cleanup);

const answer = (directKnown: unknown, relations: unknown[]) => ({
  sources: [
    {
      lockfileKind: 'cargo-lock',
      ref: 'main',
      componentCount: relations.length,
      lastSeenAt: '2026-12-23T16:02:03.138Z',
      directKnown,
    },
  ],
  total: relations.length,
  items: relations.map((relation, i) => ({
    ecosystem: 'crates.io',
    name: `p${i}`,
    version: '1.0.0',
    finding: null,
    relation,
  })),
  nextCursor: null,
});
const list = async (body: unknown) => {
  const data = readDependencyPage(body);
  render(
    <DependenciesPanel
      projectId="p1"
      api={{
        listDependencies: () =>
          Promise.resolve({ ok: true, status: 200, data } as never),
      }}
    />,
    { wrapper: i18nWrapper('ja') }
  );
  return (await screen.findAllByTestId('dependency-item')).map(
    e => e.textContent
  );
};
const NOTE = /どれが直接の依存かは分かりません/;

describe('the list of checked dependencies', () => {
  it('marks each package direct or transitive', async () => {
    expect(await list(answer(true, ['direct', 'transitive']))).toEqual([
      'p0 1.0.0 直接',
      'p1 1.0.0 間接',
    ]);
    expect(screen.getByTestId('dependencies-sources').textContent).not.toMatch(
      NOTE
    );
  });

  it('says once that it is not known, and marks no package', async () => {
    expect(await list(answer(false, ['unknown', 'unknown']))).toEqual([
      'p0 1.0.0',
      'p1 1.0.0',
    ]);
    expect(screen.getByTestId('dependencies-sources').textContent).toMatch(
      NOTE
    );
  });

  it('says it of the lockfile that does not tell, when there are two', async () => {
    const known = answer(true, ['direct']);
    const not = answer(false, ['unknown']);
    await list({
      ...known,
      sources: [
        ...known.sources,
        { ...not.sources[0], lockfileKind: 'poetry-lock' },
      ],
    });
    const [cargo, poetry] = screen
      .getByTestId('dependencies-sources')
      .querySelectorAll('li');
    expect(cargo!.textContent).not.toMatch(NOTE);
    expect(poetry!.textContent).toMatch(/^poetry\.lock.*この lockfile では/);
  });

  it('says nothing for an answer without the fields', async () => {
    expect(await list(answer(undefined, [undefined]))).toEqual(['p0 1.0.0']);
    expect(screen.getByTestId('dependencies-sources').textContent).not.toMatch(
      NOTE
    );
  });
});

const finding = (
  id: string,
  dependency?: FindingItem['dependency']
): FindingItem => ({
  id,
  ecosystem: 'npm',
  name: 'tar',
  version: '7.5.22',
  isMalicious: false,
  openedAt: '2026-11-16T05:48:00Z',
  firstSeenAt: '2026-11-16T05:48:00Z',
  resolvedAt: null,
  acknowledgedAt: null,
  project: { id, name: `Project ${id}`, slug: id },
  advisory: { id: 'GHSA-aaaa-0000', summary: 's', withdrawn: false },
  ...(dependency ? { dependency } : {}),
});
const cards = (...findings: FindingItem[]) => {
  render(
    <InboxList
      items={groupItems(buildInbox(findings, []))}
      teamId="t"
      onAcknowledgeFinding={vi.fn()}
    />,
    { wrapper: i18nWrapper('ja') }
  );
  return screen.queryAllByTestId('finding-relation').map(e => e.textContent);
};

describe('a finding card', () => {
  it.each([
    ['direct', '直接の依存'],
    ['transitive', '間接の依存（ほかのパッケージを通して入ったもの）'],
    ['unknown', '直接の依存かどうかは不明'],
  ] as const)('says %s', (relation, text) => {
    expect(cards(finding('a', { relation }))).toEqual([text]);
  });

  it('says nothing when the version is not in the lockfile shown', () => {
    expect(cards(finding('a'))).toEqual([]);
  });

  it('says it for each project when one card stands for several', () => {
    expect(
      cards(
        finding('a', { relation: 'direct' }),
        finding('b'),
        finding('c', { relation: 'transitive' })
      )
    ).toEqual([
      '直接の依存',
      '間接の依存（ほかのパッケージを通して入ったもの）',
    ]);
    expect(screen.getAllByRole('article')).toHaveLength(1);
  });
});
