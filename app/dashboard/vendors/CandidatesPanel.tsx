'use client';

import { useId, useRef, useState } from 'react';
import { PlusIcon } from '@heroicons/react/16/solid';
import {
  useBusyAction,
  type BusyAction,
  type PressSource,
} from '@/app/lib/a11y/busy-action';
import { useI18n } from '@/app/lib/i18n/I18nProvider';
import { format } from '@/app/lib/i18n/messages';
import { ADD_VENDORS_MAX } from '@/app/lib/vendors/limits';
import { BTN, BTN_PRIMARY, PANEL } from '../_shared/ui';
import {
  failureText,
  isOk,
  type ActionOutcome,
} from '../_shared/action-outcome';
import type { CandidatesState, VendorCandidateItem } from './candidates-model';

/**
 * "Candidates found in your repositories" (ADR-0028 section 5): vendors the connected repositories suggest, each with
 * its clues (which repository, which dependency / file / action; a weak clue is said to be weak). Nothing is added
 * by itself: "Add" and "Dismiss" are offered to OWNER / ADMIN only. While the flag is off the panel says the check is
 * stopped and shows no candidate.
 */
export default function CandidatesPanel({
  state,
  canManage,
  onAdd,
  onAddAll,
  onDismiss,
}: {
  state: CandidatesState;
  canManage: boolean;
  /** Resolves true on success (the content reloads the lists) */
  onAdd: (vendorId: string) => Promise<ActionOutcome>;
  /** Adds several at once. Absent: only one at a time is offered. */
  onAddAll?: (vendorIds: string[]) => Promise<ActionOutcome>;
  onDismiss: (
    vendorId: string,
    seenEvidenceAt: string
  ) => Promise<ActionOutcome>;
}) {
  const { m } = useI18n();
  const t = m.vendors.candidates;
  const vendorsText = m.vendors;
  const id = useId();
  // An added or dismissed candidate leaves the list, and its button with it: the heading takes the focus then
  const titleRef = useRef<HTMLHeadingElement>(null);
  const action = useBusyAction({ fallbackRef: titleRef });
  const [error, setError] = useState<string | null>(null);
  // The flag is off and the team has never turned the check on: nothing was stopped, so nothing is said
  if (state.kind === 'ready' && !state.data.enabled && !state.data.stopped)
    return null;

  // "Add all" leaves the weak ones out: the only clue is the name of a file
  const all = state.kind === 'ready' ? state.data.candidates : [];
  const strongAll = all.filter(c => !c.weak).map(c => c.vendor.id);
  const strong = strongAll.slice(0, ADD_VENDORS_MAX);
  const weakCount = all.filter(c => c.weak).length;

  function run(
    act: () => Promise<ActionOutcome>,
    message: string,
    source: PressSource
  ) {
    void action.run(async () => {
      setError(null);
      const outcome = await act();
      if (!isOk(outcome))
        setError(failureText(outcome, message, vendorsText.actionErrors));
    }, source);
  }

  return (
    <section
      aria-labelledby={`${id}-title`}
      className="space-y-3"
      data-testid="vendor-candidates"
    >
      <h2
        id={`${id}-title`}
        ref={titleRef}
        tabIndex={-1}
        className="text-base font-semibold text-fg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
      >
        {t.title}
      </h2>
      {state.kind === 'failed' ? (
        <p role="alert" className="text-sm text-danger">
          {t.failed}
        </p>
      ) : !state.data.enabled ? (
        <div
          role="status"
          data-testid="candidates-stopped"
          className={`${PANEL} space-y-1 p-4`}
        >
          <p className="text-sm font-medium text-fg">{t.stopped}</p>
          <p className="text-sm text-fg-muted">{t.stoppedHint}</p>
        </div>
      ) : (
        <>
          <p className="max-w-prose text-sm text-fg-muted">{t.description}</p>
          {/* The failure is announced by the alert inside; the wrapper is a stable region that does not announce twice */}
          <div role="status" aria-live="off">
            {error && (
              <p role="alert" className="text-sm text-danger">
                {error}
              </p>
            )}
          </div>
          {canManage && onAddAll && strong.length > 1 && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
              <button
                type="button"
                className={BTN_PRIMARY}
                {...action.buttonProps}
                onClick={e => run(() => onAddAll(strong), t.addFailed, e)}
              >
                <PlusIcon className="size-4" aria-hidden="true" />
                {format(
                  strong.length < strongAll.length ? t.addFirst : t.addAll,
                  { n: strong.length }
                )}
              </button>
              {weakCount > 0 && (
                <p className="text-sm text-fg-muted">
                  {format(t.addAllWeak, { n: weakCount })}
                </p>
              )}
            </div>
          )}
          {state.data.candidates.length === 0 ? (
            <p
              data-testid="candidates-empty"
              className={`${PANEL} p-4 text-sm text-fg-muted`}
            >
              {t.empty}
            </p>
          ) : (
            <ul
              className={`${PANEL} divide-y divide-line`}
              data-testid="candidates-list"
            >
              {state.data.candidates.map(c => (
                <Candidate
                  key={c.vendor.id}
                  candidate={c}
                  canManage={canManage}
                  buttonProps={action.buttonProps}
                  onAdd={e => run(() => onAdd(c.vendor.id), t.addFailed, e)}
                  onDismiss={e =>
                    run(
                      () => onDismiss(c.vendor.id, c.evidenceChangedAt),
                      t.dismissFailed,
                      e
                    )
                  }
                />
              ))}
            </ul>
          )}
          {!canManage && state.data.candidates.length > 0 && (
            <p className="text-sm text-fg-muted">{t.viewerHint}</p>
          )}
        </>
      )}
    </section>
  );
}

function Candidate({
  candidate: c,
  canManage,
  buttonProps,
  onAdd,
  onDismiss,
}: {
  candidate: VendorCandidateItem;
  canManage: boolean;
  buttonProps: BusyAction['buttonProps'];
  onAdd: (e: PressSource) => void;
  onDismiss: (e: PressSource) => void;
}) {
  const { m } = useI18n();
  const t = m.vendors.candidates;
  const name = c.vendor.displayName;
  return (
    <li
      className="space-y-2 px-4 py-3"
      data-testid="candidate"
      data-weak={c.weak ? 'true' : 'false'}
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium text-fg">
            {name}
          </span>
          <span className="block truncate font-mono text-xs text-fg-muted">
            {c.vendor.slug}
          </span>
        </span>
        {c.weak && (
          <span className="rounded border border-line px-1.5 py-0.5 text-xs text-fg-muted">
            {t.weak}
          </span>
        )}
        {canManage && (
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className={BTN_PRIMARY}
              {...buttonProps}
              onClick={onAdd}
            >
              <PlusIcon className="size-4" aria-hidden="true" />
              {t.add}
              <span className="sr-only">{format(t.addSr, { name })}</span>
            </button>
            <button
              type="button"
              className={BTN}
              {...buttonProps}
              onClick={onDismiss}
            >
              {t.dismiss}
              <span className="sr-only">{format(t.dismissSr, { name })}</span>
            </button>
          </div>
        )}
      </div>
      {c.weak && <p className="text-sm text-fg-muted">{t.weakHint}</p>}
      <div>
        <p className="text-xs font-medium text-fg-muted">{t.evidenceTitle}</p>
        <ul className="mt-1 space-y-1.5">
          {c.repositories.map(r => (
            <li key={r.fullName} className="text-sm text-fg">
              <span className="break-all font-mono text-xs">
                {format(t.inRepo, { repo: r.fullName })}
              </span>
              <ul className="ml-4 list-disc text-sm text-fg-muted">
                {r.evidence.map(e => (
                  <li key={`${e.kind}:${e.value}`}>
                    {t.kind[e.kind]}:{' '}
                    <span className="break-all font-mono">{e.value}</span>
                    {e.weak && ` ${t.evidenceWeak}`}
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
        {c.repositoryCount > c.repositories.length && (
          <p className="mt-1 text-xs text-fg-muted">
            {format(t.moreRepositories, {
              count: c.repositoryCount - c.repositories.length,
            })}
          </p>
        )}
      </div>
      {canManage && <p className="text-xs text-fg-muted">{t.dismissHint}</p>}
    </li>
  );
}
