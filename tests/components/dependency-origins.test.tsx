/** Where a package comes from (ADR-0033 section 2) on the screens: the dependency list and the finding cards. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import DependenciesPanel from '@/app/dashboard/projects/DependenciesPanel';
import { readDependencyPage } from '@/app/dashboard/projects/dependencies-api';
import { InboxList } from '@/app/dashboard/inbox/InboxList';
import { buildInbox, type FindingItem } from '@/app/dashboard/inbox/model';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

afterEach(cleanup);

const list = async (locale: 'ja' | 'en', relation: string, via: unknown) => {
  const data = readDependencyPage({
    sources: [
      {
        lockfileKind: 'yarn-lock',
        ref: 'main',
        componentCount: 1,
        lastSeenAt: '2026-12-23T16:02:03.138Z',
        directKnown: true,
      },
    ],
    total: 1,
    items: [
      {
        ecosystem: 'npm',
        name: 'ms',
        version: '2.1.3',
        finding: null,
        relation,
        via,
      },
    ],
    nextCursor: null,
  });
  render(
    <DependenciesPanel
      projectId="p1"
      api={{
        listDependencies: () =>
          Promise.resolve({ ok: true, status: 200, data } as never),
      }}
    />,
    { wrapper: i18nWrapper(locale) }
  );
  return (await screen.findByTestId('dependency-item')).textContent;
};
const card = (locale: 'ja' | 'en', dependency: FindingItem['dependency']) => {
  const finding: FindingItem = {
    id: 'f',
    ecosystem: 'npm',
    name: 'ms',
    version: '2.1.3',
    isMalicious: false,
    openedAt: '2026-11-16T05:48:00Z',
    firstSeenAt: '2026-11-16T05:48:00Z',
    resolvedAt: null,
    acknowledgedAt: null,
    project: { id: 'p', name: 'P', slug: 'p' },
    advisory: { id: 'GHSA-aaaa-0000', summary: 's', withdrawn: false },
    ...(dependency ? { dependency } : {}),
  };
  render(
    <InboxList
      items={buildInbox([finding], [])}
      teamId="t"
      onAcknowledgeFinding={vi.fn()}
    />,
    { wrapper: i18nWrapper(locale) }
  );
  return screen.getByTestId('finding-relation').textContent;
};
const ONE = { names: ['debug'], more: false };
const MANY = { names: ['@s/a', 'b', 'c'], more: true };
const NONE = { names: [], more: false };

describe('the list of checked dependencies', () => {
  it.each([
    ['ja', ONE, 'ms 2.1.3 間接（debug 経由）'],
    ['ja', MANY, 'ms 2.1.3 間接（@s/a、b、c ほか経由）'],
    ['ja', NONE, 'ms 2.1.3 間接（照合していない依存を経由）'],
    ['en', ONE, 'ms 2.1.3 transitive, via debug'],
    ['en', MANY, 'ms 2.1.3 transitive, via @s/a, b, c and others'],
  ] as const)('%s %j', async (locale, via, text) => {
    expect(await list(locale, 'transitive', via)).toBe(text);
  });

  it.each([
    [undefined],
    ['debug'],
    [{ names: 'debug', more: false }],
    [{ names: [1], more: true }],
    [{ names: [] }],
  ])('says only that it is transitive for %j', async via => {
    expect(await list('ja', 'transitive', via)).toBe('ms 2.1.3 間接');
  });

  it('never says it of a direct one', async () => {
    expect(await list('ja', 'direct', ONE)).toBe('ms 2.1.3 直接');
  });
});

describe('a finding card', () => {
  it.each([
    ['ja', ONE, '間接の依存（debug 経由）'],
    ['ja', MANY, '間接の依存（@s/a、b、c ほか経由）'],
    ['ja', NONE, '間接の依存（照合していない依存を経由）'],
    ['en', ONE, 'Transitive dependency (via debug)'],
    ['en', MANY, 'Transitive dependency (via @s/a, b, c and others)'],
  ] as const)('%s %j', (locale, via, text) => {
    expect(card(locale, { relation: 'transitive', via })).toBe(text);
  });
});
