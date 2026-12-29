'use client';

import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { READABLE_LOCKFILES } from '@/app/lib/github/known-lockfiles';
import { useI18n } from '@/app/lib/i18n/I18nProvider';
import { formatDateTime } from '@/app/lib/i18n/format';
import { format } from '@/app/lib/i18n/messages';
import { RowsSkeleton } from '../_shared/shared';
import { transitiveText } from '../_shared/relation-text';
import { BTN, PANEL } from '../_shared/ui';
import { useLoad } from '../useLoad';
import {
  dependenciesApi,
  RELATIONS,
  type DependenciesApi,
  type DependencyItem,
  type DependencyPage,
  type DependencyRelation,
} from './dependencies-api';

/** The file a stored lockfile kind stands for; a kind this code does not know is shown as it is. */
const LOCKFILE_FILE: Record<string, string> = Object.fromEntries(
  READABLE_LOCKFILES.map(({ kind, name }) => [kind, name])
);

/**
 * The packages of the project that are checked, with their number: without it "no finding" and "nothing was read" look
 * the same. Open from the start, for every member of the team. The list itself scrolls, so a long one does not push the
 * sections below it away.
 */
export default function DependenciesPanel({
  projectId,
  api = dependenciesApi,
  onSettled,
  lastRead = false,
}: {
  projectId: string;
  api?: DependenciesApi;
  /** Called once the first read has finished (list or failure): the panel has taken its height. */
  onSettled?: () => void;
  /** The project is not being checked now: the list is that of the lockfile that was read last */
  lastRead?: boolean;
}) {
  const { m, locale } = useI18n();
  const t = m.projects.dependencies;
  const id = useId();
  // Only the packages of this relation; null: all of them
  const [relation, setRelation] = useState<DependencyRelation | null>(null);
  // The number of the choice: the same kind may be chosen again before its list was there
  const [choice, setChoice] = useState(0);
  const load = useLoad<
    DependencyPage & {
      relation: DependencyRelation | null;
      choice: number;
      projectId: string;
    }
  >(
    async signal => {
      const result = await (relation
        ? api.listDependencies(projectId, signal, undefined, relation)
        : api.listDependencies(projectId, signal));
      if (result.ok === false) return result;
      return {
        ...result,
        data: { ...result.data, relation, choice, projectId },
      };
    },
    [api, projectId, relation, choice]
  );
  const settled = load.state === 'ready' || load.state === 'error';
  useEffect(() => {
    if (settled) onSettled?.();
    // Only the transition into "settled" matters, not a new callback identity
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settled]);
  // Pages read with "Show more" after the first, dropped when the first page is read again
  const [more, setMore] = useState<{
    items: DependencyItem[];
    nextCursor: string | null;
    from: unknown;
  } | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [failedFrom, setFailedFrom] = useState<unknown>(null);
  const [announce, setAnnounce] = useState('');
  /** The "Show more" that is on its way */
  const loading = useRef<object | null>(null);
  const shownFirst = useRef<unknown>(null);
  const focusIndex = useRef<number | null>(null);

  // (kept while another kind is read and when that fails, so that the switch stays)
  const first = load.data?.projectId === projectId ? load.data : null;
  const extra = more && more.from === first ? more : null;
  const items = first ? [...first.items, ...(extra?.items ?? [])] : [];
  // The list of the relation that was chosen before stays until the new one is there
  const switching = first !== null && first.choice !== choice;
  const failed = load.state === 'error';
  const counts = first?.relations;
  const kinds = counts
    ? RELATIONS.filter(r => counts[r] > 0 || r === relation)
    : [];
  const listTotal =
    first?.relation && counts ? counts[first.relation] : (first?.total ?? 0);
  const nextCursor = extra ? extra.nextCursor : (first?.nextCursor ?? null);

  useLayoutEffect(() => {
    shownFirst.current = first;
  });
  // (in the layout effect: a passive one runs a moment later, and until then the focus is nowhere once the button is gone)
  useLayoutEffect(() => {
    // After the render that has the new rows: the first of them takes the focus (the button may be gone)
    if (focusIndex.current !== null)
      document.getElementById(`${id}-${focusIndex.current}`)?.focus();
    focusIndex.current = null;
  });

  const loadMore = async () => {
    if (!first || !nextCursor || loading.current || switching) return;
    const own = (loading.current = {});
    setLoadingMore(true);
    setFailedFrom(null);
    setAnnounce('');
    const result = await api.listDependencies(projectId, undefined, nextCursor);
    // Another kind was chosen meanwhile
    if (loading.current !== own) return;
    loading.current = null;
    setLoadingMore(false);
    // Another project meanwhile: this page belongs to the old list
    if (shownFirst.current !== first) return;
    if (!result.ok) return setFailedFrom(first);
    const added = result.data.items.length;
    setMore({
      items: [...(extra?.items ?? []), ...result.data.items],
      nextCursor: result.data.nextCursor,
      from: first,
    });
    setAnnounce(format(t.loadedMore, { count: added }));
    focusIndex.current = added > 0 ? items.length : items.length - 1;
  };

  const chosen = useRef(false);
  useEffect(() => {
    // Said once the list that was asked for is there, not for the first one
    if (!chosen.current || !first || switching) return;
    chosen.current = false;
    setAnnounce(
      format(t.filtered, {
        kind: relation ? t.filter[relation] : t.filter.all,
        count: listTotal,
      })
    );
  }, [first, switching, relation, listTotal, t]);
  const choose = (next: DependencyRelation | null) => {
    if (next === relation) return;
    chosen.current = true;
    setAnnounce('');
    setRelation(next);
    setChoice(n => n + 1);
    loading.current = null;
    setLoadingMore(false);
    if (failed) load.retry();
  };

  const pressed = useRef<HTMLButtonElement>(null);
  const retry = () => {
    // The button goes away: the focus goes to the kind that is read again
    pressed.current?.focus();
    load.retry();
  };
  const failure = (
    <div
      role="status"
      data-testid="dependencies-error"
      className={`${PANEL} flex flex-wrap items-center gap-x-3 gap-y-2 p-4`}
    >
      <p className="min-w-0 flex-1 text-sm text-fg">{t.failed}</p>
      <button type="button" onClick={retry} className={BTN}>
        {t.retry}
      </button>
    </div>
  );

  return (
    <section
      id="dependencies"
      aria-labelledby={`${id}-title`}
      className="scroll-mt-4 space-y-3"
      data-testid="dependencies-panel"
    >
      <h2 id={`${id}-title`} className="text-base font-semibold text-fg">
        {first && first.sources.length > 0
          ? format(lastRead ? t.titleCountLastRead : t.titleCount, {
              count: first.total,
            })
          : lastRead
            ? t.titleLastRead
            : t.title}
      </h2>
      {!first && !failed && (
        <RowsSkeleton
          rows={2}
          label={t.loading}
          testId="dependencies-loading"
        />
      )}
      {!first && failed && failure}
      {first && first.sources.length === 0 && (
        <p className="text-sm text-fg-muted" data-testid="dependencies-never">
          {t.never}
        </p>
      )}
      {first && first.sources.length > 0 && (
        <>
          <div className="max-w-prose space-y-1 text-sm text-fg-muted">
            <ul data-testid="dependencies-sources">
              {first.sources.map(s => (
                <li key={s.lockfileKind} className="break-words">
                  {format(t.source, {
                    file: LOCKFILE_FILE[s.lockfileKind] ?? s.lockfileKind,
                    ref: s.ref,
                    count: s.componentCount,
                    time: formatDateTime(s.lastSeenAt, locale) ?? s.lastSeenAt,
                  })}
                  {s.directKnown === false && s.componentCount > 0 && (
                    <span className="block">{t.directUnknown}</span>
                  )}
                </li>
              ))}
            </ul>
            <p>{lastRead ? t.hintLastRead : t.hint}</p>
          </div>
          {counts && (kinds.length > 1 || relation) && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <div
                role="group"
                aria-label={t.filterLabel}
                data-testid="dependencies-filter"
                className="inline-flex max-w-full flex-wrap rounded-md border border-line p-0.5"
              >
                {[null, ...kinds].map(kind => (
                  <button
                    key={kind ?? 'all'}
                    ref={kind === relation ? pressed : undefined}
                    type="button"
                    aria-pressed={kind === relation}
                    onClick={() => choose(kind)}
                    className={`h-8 rounded px-3 text-sm transition-colors ${
                      kind === relation
                        ? 'bg-raised font-medium text-fg'
                        : 'text-fg-muted hover:text-fg'
                    }`}
                  >
                    {format(t.filterCount, {
                      kind: kind ? t.filter[kind] : t.filter.all,
                      count: kind ? counts[kind] : first.total,
                    })}
                  </button>
                ))}
              </div>
              {switching && !failed && (
                <p aria-hidden="true" className="text-sm text-fg-muted">
                  {t.loading}
                </p>
              )}
            </div>
          )}
          {failed ? (
            failure
          ) : items.length === 0 ? (
            <p
              className="text-sm text-fg-muted"
              data-testid="dependencies-empty"
            >
              {first.relation ? t.emptyFiltered : t.empty}
            </p>
          ) : (
            <div
              key={first.relation ?? 'all'}
              role="region"
              aria-label={t.listLabel}
              aria-busy={switching}
              tabIndex={0}
              className={`${PANEL} relative max-h-96 overflow-y-auto`}
            >
              <ul className="grid gap-x-6 sm:grid-cols-2 xl:grid-cols-3">
                {items.map((item, i) => (
                  <li
                    key={`${item.ecosystem} ${item.name} ${item.version}`}
                    id={`${id}-${i}`}
                    tabIndex={-1}
                    data-testid="dependency-item"
                    className="min-w-0 break-words px-1 py-1 text-sm text-fg focus:outline-none focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2"
                  >
                    {item.name}{' '}
                    <span className="text-fg-muted">{item.version}</span>
                    {first.sources.length > 1 && (
                      <span className="text-xs text-fg-muted">
                        {' '}
                        {item.ecosystem}
                      </span>
                    )}
                    {(item.relation === 'direct' ||
                      item.relation === 'transitive') && (
                      <span className="text-xs text-fg-muted">
                        {' '}
                        {item.relation === 'direct'
                          ? t.direct
                          : transitiveText(t, item.via)}
                      </span>
                    )}
                    {item.finding && (
                      <span
                        className={`text-xs font-semibold ${item.finding === 'malicious' ? 'text-danger' : 'text-warning'}`}
                      >
                        {' '}
                        {t[item.finding]}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {nextCursor && !failed && (
            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                className={BTN}
                aria-disabled={loadingMore || switching}
                onClick={() => void loadMore()}
              >
                {loadingMore
                  ? t.loadingMore
                  : format(t.loadMore, {
                      shown: items.length,
                      total: listTotal,
                    })}
              </button>
              <div role="status" aria-live="polite">
                {failedFrom === first && (
                  <p className="text-sm text-danger">{t.moreFailed}</p>
                )}
              </div>
            </div>
          )}
        </>
      )}
      <div role="status" aria-live="polite" className="sr-only">
        {announce}
      </div>
    </section>
  );
}
