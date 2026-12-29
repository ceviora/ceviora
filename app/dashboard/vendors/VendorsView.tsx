'use client';

import { StoppedNotice } from '../StoppedNotice';
import { TeamSettingsLink } from '../_shared/TeamSettingsLink';
import { useId, useLayoutEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { PlusIcon } from '@heroicons/react/16/solid';
import { useBusyAction, type PressSource } from '@/app/lib/a11y/busy-action';
import { useI18n } from '@/app/lib/i18n/I18nProvider';
import { format } from '@/app/lib/i18n/messages';
import { LoadError, RowsSkeleton } from '../_shared/shared';
import { BTN, BTN_PRIMARY, INPUT, LABEL, PANEL } from '../_shared/ui';
import CandidatesPanel from './CandidatesPanel';
import IncidentsPanel from './IncidentsPanel';
import VendorPicker, { matchesVendor } from './VendorPicker';
import { swapAndFocus } from '@/app/lib/a11y/focus-after-swap';
import {
  failureText,
  isOk,
  type ActionOutcome,
} from '../_shared/action-outcome';
import type { CandidatesState } from './candidates-model';
import { isManager, type TeamRole } from '../_shared/team';
import type { IncidentItem, TeamVendorItem, VendorItem } from './model';

export interface VendorsViewProps {
  state: 'loading' | 'error' | 'ready';
  teams: { id: string; name: string }[];
  teamId: string | null;
  onTeamChange: (teamId: string) => void;
  /** The caller's role in the selected team. Add / remove are offered only to OWNER / ADMIN. */
  role: TeamRole | null;
  inventory: TeamVendorItem[];
  catalog: VendorItem[];
  incidents: IncidentItem[];
  /** The list was cut at the server's limit (the newest are shown): says so under the list */
  incidentsTruncated?: boolean;
  /** Breaches are not looked for at some or all of the vendors: an empty list is not "nothing happened" */
  watchOff?: boolean;
  onRetry?: () => void;
  /** Each resolves true (or `{ ok: true }`) on success; a failure carries its HTTP status (the content reloads the lists) */
  onAdd: (vendorId: string) => Promise<ActionOutcome>;
  /** Several at once, all or none. Absent: only one at a time is offered. */
  onAddMany?: (
    vendorIds: string[]
  ) => Promise<{ ok: boolean; status: number; count?: number }>;
  onRemove: (vendorId: string) => Promise<ActionOutcome>;
  onAcknowledge: (noticeId: string) => Promise<ActionOutcome>;
  focusIncidentId?: string | null;
  /** The vendors the team's repositories suggest */
  candidates: CandidatesState;
  onDismissCandidate: (
    vendorId: string,
    seenEvidenceAt: string
  ) => Promise<ActionOutcome>;
  /** The global role is SUPER_ADMIN (null: not known yet). Only chooses the guidance; the APIs authorize. */
  isSuperAdmin?: boolean | null;
}

/** Says the incident list was cut at the server's limit (the newest are shown); nothing when it was not. */
function IncidentsCutNote({ cut, count }: { cut?: boolean; count: number }) {
  const { m } = useI18n();
  if (!cut) return null;
  return (
    <p
      role="status"
      data-testid="vendor-incidents-truncated"
      className="text-sm text-fg-muted"
    >
      {format(m.vendors.incidentsTruncated, { count })}
    </p>
  );
}

/** With more than this many vendors to add, a field narrows the list (a short list is read faster than typed). */
const FIND_FROM = 10;

/** Vendors: which SaaS the team uses, and the incidents of those vendors. Presentational; data lives in VendorsContent. */
export default function VendorsView({
  state,
  teams,
  teamId,
  onTeamChange,
  role,
  inventory,
  catalog,
  incidents,
  incidentsTruncated,
  watchOff = false,
  onRetry,
  onAdd,
  onAddMany,
  onRemove,
  onAcknowledge,
  focusIncidentId,
  candidates,
  onDismissCandidate,
  isSuperAdmin = null,
}: VendorsViewProps) {
  const { m } = useI18n();
  const t = m.vendors;
  const ids = useId();
  const [selected, setSelected] = useState('');
  const [find, setFind] = useState('');
  // An added or removed vendor changes what the pressed button is (it goes, or has nothing to add): the select for the
  // next add takes the focus then (WCAG 2.4.3)
  const addRef = useRef<HTMLSelectElement>(null);
  const action = useBusyAction({ fallbackRef: addRef });
  // Adding several closes the list with its button: the heading of what the team uses takes the focus
  const inventoryRef = useRef<HTMLHeadingElement>(null);
  const manyAction = useBusyAction({ fallbackRef: inventoryRef });
  const [picking, setPicking] = useState(false);
  const [pickError, setPickError] = useState<string | null>(null);
  // Whose request is out: the list of another team can be used meanwhile
  const [sentTeam, setSentTeam] = useState<string | null>(null);
  // The team on the screen when an answer comes: one for the team before must not say or close anything here
  const shownTeam = useRef(teamId);
  useLayoutEffect(() => {
    shownTeam.current = teamId;
  });
  const [addedCount, setAddedCount] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const canManage = isManager(role);
  const used = new Set(inventory.map(i => i.vendor.id));
  const addable = catalog.filter(v => !used.has(v.id));
  // The chosen value is only valid while it can still be added (the lists change under it after an add or a reload)
  // The catalog has aliases a person types (AWS, Jira, Firebase) that the option's text does not start with
  // (nothing typed counts once the list is short and the field is gone)
  const query = addable.length > FIND_FROM ? find.trim().toLowerCase() : '';
  const found = query ? addable.filter(v => matchesVendor(v, query)) : addable;
  const picked = found.some(v => v.id === selected) ? selected : '';
  // One match is the answer: it needs no second step
  const choice = picked || (query && found.length === 1 ? found[0]!.id : '');

  // Another team: the previous team's message and choice do not apply
  const [seenTeam, setSeenTeam] = useState(teamId);
  if (seenTeam !== teamId) {
    setSeenTeam(teamId);
    setError(null);
    setSelected('');
    setFind('');
    setPicking(false);
    setPickError(null);
    setAddedCount(null);
  }

  function run(
    act: () => Promise<ActionOutcome>,
    message: string,
    source: PressSource
  ) {
    void action.run(async () => {
      setError(null);
      setAddedCount(null);
      const outcome = await act();
      if (!isOk(outcome))
        setError(failureText(outcome, message, t.actionErrors));
    }, source);
  }

  /** What came of it, or null when another team is on the screen now */
  async function addMany(
    vendorIds: string[]
  ): Promise<{ ok: boolean; status: number } | null> {
    setSentTeam(teamId);
    setError(null);
    setPickError(null);
    setAddedCount(null);
    const outcome = await onAddMany!(vendorIds);
    if (shownTeam.current !== teamId) return null;
    if (outcome.ok) setAddedCount(outcome.count ?? vendorIds.length);
    return outcome;
  }

  return (
    <div className="w-full max-w-screen-2xl space-y-6 px-4 py-4 lg:px-6 lg:py-6">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <h1 className="text-xl font-semibold text-fg">{t.title}</h1>
        {teams.length > 1 && (
          <div className="flex items-center gap-2">
            <label htmlFor={`${ids}-team`} className="text-sm text-fg-muted">
              {t.fieldTeam}
            </label>
            <select
              id={`${ids}-team`}
              className={`${INPUT} w-auto`}
              value={teamId ?? ''}
              onChange={e => onTeamChange(e.target.value)}
            >
              {teams.map(t => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
          </div>
        )}
      </div>

      {state === 'loading' && (
        <RowsSkeleton label={t.loading} testId="vendors-loading" />
      )}
      {state === 'error' && (
        <LoadError onRetry={onRetry} testId="vendors-error" />
      )}

      {state === 'ready' && teams.length === 0 && (
        <p
          data-testid="no-teams"
          className={`${PANEL} p-4 text-sm text-fg-muted`}
        >
          {t.noTeams} <TeamSettingsLink />
        </p>
      )}

      {state === 'ready' && teams.length > 0 && (
        <>
          <StoppedNotice
            data={{ vendorWatchOff: watchOff && inventory.length > 0 }}
          />
          {/* The failure is announced by the alert inside; the wrapper is a stable region that does not announce twice */}
          <div role="status" aria-live="off">
            {error && (
              <p role="alert" className="text-sm text-danger">
                {error}
              </p>
            )}
          </div>

          <section aria-labelledby={`${ids}-inv`} className="space-y-3">
            <h2
              id={`${ids}-inv`}
              ref={inventoryRef}
              tabIndex={-1}
              className="text-base font-semibold text-fg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
            >
              {t.inventoryTitle}
            </h2>
            <p role="status" className="text-sm text-fg empty:hidden">
              {addedCount !== null && format(t.picker.added, { n: addedCount })}
            </p>

            {canManage && onAddMany && !picking && addable.length > 1 && (
              <button
                id={`${ids}-pick`}
                type="button"
                className={inventory.length === 0 ? BTN_PRIMARY : BTN}
                onClick={() =>
                  swapAndFocus(`${ids}-filter`, () => {
                    setError(null);
                    setAddedCount(null);
                    setPicking(true);
                  })
                }
              >
                {t.picker.open}
              </button>
            )}
            {canManage && picking && (
              <VendorPicker
                filterId={`${ids}-filter`}
                addable={addable}
                inUse={inventory.map(i => i.vendor)}
                watchOff={watchOff}
                buttonProps={manyAction.buttonProps}
                error={pickError}
                busy={manyAction.busy && sentTeam === teamId}
                onSubmit={(vendorIds, e) =>
                  void manyAction.run(async () => {
                    const outcome = await addMany(vendorIds);
                    if (!outcome) return;
                    if (outcome.ok) setPicking(false);
                    else
                      setPickError(
                        failureText(outcome, t.addFailed, t.actionErrors)
                      );
                  }, e)
                }
                onClose={() =>
                  // Its button is there only while two or more can be added
                  swapAndFocus(
                    addable.length > 1 ? `${ids}-pick` : `${ids}-inv`,
                    () => {
                      setPickError(null);
                      setPicking(false);
                    }
                  )
                }
              />
            )}

            {canManage && !picking && (
              <form
                data-testid="vendor-add-form"
                className="flex flex-wrap items-end gap-2"
                onSubmit={e => {
                  e.preventDefault();
                  // (a submit button that is aria-disabled still submits: the guard is in run)
                  if (!choice) return;
                  const vendorId = choice;
                  run(
                    async () => {
                      const outcome = await onAdd(vendorId);
                      if (isOk(outcome)) {
                        setSelected('');
                        setFind('');
                      }
                      return outcome;
                    },
                    t.addFailed,
                    e
                  );
                }}
              >
                {addable.length > FIND_FROM && (
                  <div className="min-w-0 basis-full sm:max-w-xs sm:basis-auto sm:flex-1">
                    <label htmlFor={`${ids}-find`} className={LABEL}>
                      {t.findLabel}
                    </label>
                    <input
                      id={`${ids}-find`}
                      type="search"
                      autoComplete="off"
                      className={`${INPUT} mt-1`}
                      placeholder={t.findPlaceholder}
                      value={find}
                      onChange={e => setFind(e.target.value)}
                    />
                    <p role="status" className="sr-only">
                      {query && format(t.findCount, { n: found.length })}
                    </p>
                  </div>
                )}
                <div className="min-w-0 flex-1 sm:max-w-xs">
                  <label htmlFor={`${ids}-add`} className={LABEL}>
                    {t.addLabel}
                  </label>
                  <select
                    id={`${ids}-add`}
                    ref={addRef}
                    className={`${INPUT} mt-1`}
                    value={choice}
                    onChange={e => setSelected(e.target.value)}
                    disabled={addable.length === 0}
                  >
                    <option value="">
                      {addable.length === 0
                        ? t.nothingToAdd
                        : query
                          ? format(t.findCount, { n: found.length })
                          : t.selectPlaceholder}
                    </option>
                    {found.map(v => (
                      <option key={v.id} value={v.id}>
                        {v.displayName}
                      </option>
                    ))}
                  </select>
                </div>
                <button
                  type="submit"
                  className={BTN_PRIMARY}
                  disabled={!choice}
                  {...action.buttonProps}
                >
                  <PlusIcon className="size-4" aria-hidden="true" />
                  {t.add}
                </button>
              </form>
            )}

            {(catalog.length === 0 || isSuperAdmin !== null) && (
              <div
                data-testid="catalog-guidance"
                className="space-y-1 text-sm text-fg-muted"
              >
                {catalog.length === 0 && (
                  <p data-testid="catalog-empty">
                    {isSuperAdmin === true
                      ? t.catalogGuidance.emptySuperAdmin
                      : t.catalogGuidance.empty}
                  </p>
                )}
                {isSuperAdmin === true && (
                  <p>
                    {t.catalogGuidance.superAdmin}{' '}
                    <Link
                      href="/dashboard/admin/vendors"
                      className="underline underline-offset-2 hover:text-fg"
                    >
                      {t.catalogGuidance.superAdminLink}
                    </Link>
                  </p>
                )}
                {isSuperAdmin === false && <p>{t.catalogGuidance.operator}</p>}
              </div>
            )}

            {inventory.length === 0 ? (
              <p
                data-testid="inventory-empty"
                className={`${PANEL} p-4 text-sm text-fg-muted`}
              >
                {t.inventoryEmpty}{' '}
                {canManage
                  ? watchOff
                    ? t.inventoryEmptyManagerOff
                    : t.inventoryEmptyManager
                  : t.inventoryEmptyViewer}
              </p>
            ) : (
              <ul
                className={`${PANEL} divide-y divide-line`}
                data-testid="inventory-list"
              >
                {inventory.map(({ vendor }) => (
                  <li
                    key={vendor.id}
                    className="flex min-h-14 flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium text-fg">
                        {vendor.displayName}
                      </span>
                      <span className="block truncate font-mono text-xs text-fg-muted">
                        {vendor.slug}
                      </span>
                    </span>
                    {canManage && (
                      <button
                        type="button"
                        className={BTN}
                        {...action.buttonProps}
                        onClick={e =>
                          run(() => onRemove(vendor.id), t.removeFailed, e)
                        }
                      >
                        {t.remove}
                        <span className="sr-only">
                          {format(t.removeSr, { name: vendor.displayName })}
                        </span>
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>

          <CandidatesPanel
            state={candidates}
            canManage={canManage}
            onAdd={onAdd}
            {...(onAddMany
              ? {
                  onAddAll: async (vendorIds: string[]) =>
                    (await addMany(vendorIds)) ?? true,
                }
              : {})}
            onDismiss={onDismissCandidate}
          />

          <section aria-labelledby={`${ids}-inc`} className="space-y-3">
            <h2 id={`${ids}-inc`} className="text-base font-semibold text-fg">
              {t.incidentsTitle}
            </h2>
            <IncidentsPanel
              incidents={incidents}
              onAcknowledge={onAcknowledge}
              focusIncidentId={focusIncidentId}
              watchOff={watchOff}
            />
            <IncidentsCutNote
              cut={incidentsTruncated}
              count={incidents.length}
            />
          </section>
        </>
      )}
    </div>
  );
}
