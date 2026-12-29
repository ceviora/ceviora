'use client';

import { useId, useRef, useState, type RefObject } from 'react';
import Link from 'next/link';
import {
  useBusyAction,
  useRestoreFocus,
  useWatchAfterClose,
} from '@/app/lib/a11y/busy-action';
import type { Locale } from '@/app/lib/i18n/locale';
import { useI18n } from '@/app/lib/i18n/I18nProvider';
import { format } from '@/app/lib/i18n/messages';
import { LoadError, RowsSkeleton } from '../../_shared/shared';
import {
  BTN,
  BTN_DANGER,
  BTN_PRIMARY,
  FIELD_ERROR,
  HINT,
  INPUT,
  LABEL,
  SCROLL_X,
  SELECT_INLINE,
  TD,
  TH,
} from '../../_shared/ui';
import type { ActiveTeam } from '../../_shared/teams';
import TeamDialogs, { type Notice, type PendingDialog } from './TeamDialogs';
import {
  ROLES,
  assignableRoles,
  canChangeRole,
  canDeleteTeam,
  canInvite,
  canRemoveMember,
  canRename,
  formatDate,
  type InvitationItem,
  type MemberItem,
  type TeamDetail,
  type TeamRole,
} from './model';

export interface TeamViewProps {
  state: 'loading' | 'error' | 'ready';
  teams: ActiveTeam[];
  teamId: string | null;
  onTeamChange: (teamId: string) => void;
  onRetry: () => void;
  detail: TeamDetail | null;
  /** The signed-in user's id (to find their own row) */
  userId: string | null;
  /** The site-wide role may create teams (RBAC `team:create`: ADMIN / SUPER_ADMIN) */
  canCreate: boolean;
  notices: Partial<
    Record<
      'page' | 'name' | 'members' | 'invite' | 'pending' | 'create' | 'dialog',
      Notice
    >
  >;
  busy: ReadonlySet<string>;
  dialog: PendingDialog | null;
  onDialog: (dialog: PendingDialog | null) => void;
  onRename: (name: string) => void;
  onInvite: (email: string, role: TeamRole) => Promise<boolean>;
  onInvitationAction: (
    action: 'resend' | 'cancel',
    invitation: InvitationItem
  ) => void;
  /** Resolves to false when the change was refused (the row puts its draft back to the stored role) */
  onChangeRole: (member: MemberItem, role: TeamRole) => Promise<boolean>;
  onConfirmRemove: (member: MemberItem) => void;
  onCreate: (name: string, slug: string) => Promise<boolean>;
  onConfirmDelete: () => void;
}

/** Success text (a polite live region that is always in the page) and the refusal (an alert) of one area */
function Messages({ id, notice }: { id: string; notice?: Notice }) {
  return (
    <>
      <p role="status" className="mt-2 text-sm text-success empty:hidden">
        {notice?.kind === 'ok' ? notice.text : ''}
      </p>
      {notice?.kind === 'error' && (
        <p id={id} role="alert" className={FIELD_ERROR}>
          {notice.text}
        </p>
      )}
    </>
  );
}

function Section({
  title,
  headingId,
  headingRef,
  children,
}: {
  title: string;
  headingId: string;
  /** Where the focus goes when what had it is gone after a change (the heading takes `tabindex="-1"` when it is used) */
  headingRef?: RefObject<HTMLHeadingElement | null>;
  children: React.ReactNode;
}) {
  return (
    <section
      aria-labelledby={headingId}
      className="space-y-3 border-t border-line pt-5"
    >
      <h2
        id={headingId}
        ref={headingRef}
        className="text-base font-semibold text-fg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
      >
        {title}
      </h2>
      {children}
    </section>
  );
}

/** The reason an action is not offered (shown instead of a disabled button) */
const Reason = ({ children }: { children: React.ReactNode }) => (
  <p className="text-sm text-fg-muted">{children}</p>
);

export default function TeamView(props: TeamViewProps) {
  const { m, locale } = useI18n();
  const t = m.teamSettings;
  const ids = useId();
  const { state, teams, teamId, detail, userId, notices, busy, dialog } = props;
  const role = detail?.role ?? null;
  // The create form goes away with the screen's reload after it worked, so its button is watched from here, and the
  // members' heading is where the focus goes when a removed member's button is gone (WCAG 2.4.3)
  // (the forms too: they are sent from a field with Enter as well, and the focus that was in a field must come back)
  const createRef = useRef<HTMLButtonElement>(null);
  const createFormRef = useRef<HTMLFormElement>(null);
  const nameFormRef = useRef<HTMLFormElement>(null);
  const membersHeadingRef = useRef<HTMLHeadingElement>(null);
  useRestoreFocus(busy.has('create'), createRef, undefined, createFormRef);
  // The name section is made again when the stored name changes (after a save), so its button and field are watched from
  // here too: the button turns off then (the name is the stored one) and the field takes the focus
  const saveRef = useRef<HTMLButtonElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  useRestoreFocus(busy.has('name'), saveRef, nameRef, nameFormRef);
  // A dialog closes onto the control that opened it, which may be gone with the answer (a removed member's row, a deleted
  // team): the members' heading takes the focus then
  useWatchAfterClose(dialog !== null, () => membersHeadingRef.current);

  return (
    <div className="w-full max-w-screen-2xl space-y-6 px-4 py-4 lg:px-6 lg:py-6">
      <nav aria-label={t.breadcrumb}>
        <ol className="flex flex-wrap items-center gap-x-2 text-sm text-fg-muted">
          <li>
            <Link
              href="/dashboard/settings"
              className="inline-flex min-h-6 items-center text-link underline"
            >
              {m.nav.settings}
            </Link>
          </li>
          <li aria-hidden="true">/</li>
          <li aria-current="page">{t.title}</li>
        </ol>
      </nav>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div>
          <h1 className="text-xl font-semibold text-fg">{t.title}</h1>
          <p className="mt-1 text-sm text-fg-muted">{t.description}</p>
        </div>
        {teams.length > 1 && (
          <div className="flex items-center gap-2">
            <label htmlFor={`${ids}-team`} className="text-sm text-fg-muted">
              {m.common.team}
            </label>
            <select
              id={`${ids}-team`}
              className={SELECT_INLINE}
              value={teamId ?? ''}
              onChange={e => props.onTeamChange(e.target.value)}
            >
              {teams.map(team => (
                <option key={team.id} value={team.id}>
                  {team.name}
                </option>
              ))}
            </select>
          </div>
        )}
      </div>

      <Messages id={`${ids}-page-err`} notice={notices.page} />

      {state === 'loading' && (
        <RowsSkeleton label={t.loading} testId="team-settings-loading" />
      )}
      {state === 'error' && (
        <LoadError onRetry={props.onRetry} testId="team-settings-error" />
      )}

      {state === 'ready' && !detail && (
        <p
          data-testid="no-teams"
          className="border-y border-line py-4 text-sm text-fg-muted"
        >
          {t.noTeams} {props.canCreate ? t.noTeamsAdmin : t.noTeamsUser}
        </p>
      )}

      {state === 'ready' && detail && (
        <>
          <p className="text-sm text-fg-muted">
            {format(t.yourRole, {
              team: detail.name,
              role: role ? t.roles[role] : '',
            })}
          </p>
          <NameSection
            key={`${detail.id}:${detail.name}`}
            {...props}
            saveRef={saveRef}
            nameRef={nameRef}
            formRef={nameFormRef}
            detail={detail}
            role={role}
          />
          <MembersSection
            {...props}
            headingRef={membersHeadingRef}
            detail={detail}
            role={role}
            userId={userId}
            locale={locale}
          />
          {/* A display rule: who may invite sees who is invited (the API does not narrow the list yet) */}
          {canInvite(role) && (
            <PendingSection
              {...props}
              detail={detail}
              role={role}
              locale={locale}
            />
          )}
        </>
      )}

      {state === 'ready' && (detail || props.canCreate) && (
        <div className="grid gap-x-8 gap-y-6 lg:grid-cols-2">
          {detail && <InviteSection {...props} detail={detail} role={role} />}
          {props.canCreate ? (
            <CreateSection
              notice={notices.create}
              busy={busy.has('create')}
              buttonRef={createRef}
              formRef={createFormRef}
              onCreate={props.onCreate}
            />
          ) : (
            detail && (
              <Section title={t.createTitle} headingId={`${ids}-create`}>
                <Reason>{t.createAdminOnly}</Reason>
              </Section>
            )
          )}
        </div>
      )}

      {state === 'ready' && detail && (
        <section
          aria-labelledby={`${ids}-danger`}
          className="space-y-3 rounded-lg border border-danger p-4"
        >
          <h2
            id={`${ids}-danger`}
            className="text-base font-semibold text-danger"
          >
            {t.dangerTitle}
          </h2>
          <p className="text-sm text-fg">{t.dangerBody}</p>
          {canDeleteTeam(role) ? (
            <button
              type="button"
              className={BTN_DANGER}
              onClick={() => props.onDialog({ type: 'delete' })}
            >
              {t.deleteOpen}
            </button>
          ) : (
            <Reason>{t.dangerReadOnly}</Reason>
          )}
        </section>
      )}

      <TeamDialogs
        dialog={dialog}
        teamName={detail?.name ?? ''}
        busy={busy.has('dialog')}
        error={notices.dialog?.kind === 'error' ? notices.dialog.text : null}
        onClose={() => props.onDialog(null)}
        onConfirmRemove={props.onConfirmRemove}
        onConfirmDelete={props.onConfirmDelete}
      />
    </div>
  );
}

function NameSection({
  detail,
  role,
  notices,
  busy,
  onRename,
  saveRef,
  nameRef,
  formRef,
}: TeamViewProps & {
  detail: TeamDetail;
  role: TeamRole | null;
  saveRef: RefObject<HTMLButtonElement | null>;
  nameRef: RefObject<HTMLInputElement | null>;
  formRef: RefObject<HTMLFormElement | null>;
}) {
  const { m } = useI18n();
  const t = m.teamSettings;
  const id = useId();
  const [draft, setDraft] = useState(detail.name);
  const editable = canRename(role);
  const error = notices.name?.kind === 'error';
  // The button waits with `aria-disabled` while the name is saved, and it is `disabled` while there is nothing to save
  const saving = busy.has('name');
  return (
    <Section title={t.nameTitle} headingId={`${id}-h`}>
      {editable ? (
        <form
          ref={formRef}
          onSubmit={e => {
            e.preventDefault();
            if (!saving) onRename(draft);
          }}
          className="max-w-md"
          noValidate
        >
          <label htmlFor={`${id}-name`} className={LABEL}>
            {t.nameLabel}
          </label>
          <div className="mt-1 flex flex-wrap gap-2">
            <input
              id={`${id}-name`}
              ref={nameRef}
              value={draft}
              onChange={e => setDraft(e.target.value)}
              maxLength={100}
              autoComplete="off"
              aria-invalid={error || undefined}
              aria-describedby={`${id}-hint${error ? ` ${id}-err` : ''}`}
              className={`${INPUT} min-w-48 flex-1`}
            />
            <button
              type="submit"
              ref={saveRef}
              disabled={draft.trim() === detail.name}
              aria-disabled={saving || undefined}
              className={BTN_PRIMARY}
            >
              {saving ? t.nameSaving : t.nameSave}
            </button>
          </div>
          <p id={`${id}-hint`} className={HINT}>
            {t.nameHint}
          </p>
          <Messages id={`${id}-err`} notice={notices.name} />
        </form>
      ) : (
        <>
          <p className="text-sm text-fg">{detail.name}</p>
          <Reason>{t.nameReadOnly}</Reason>
        </>
      )}
    </Section>
  );
}

/**
 * The role of one member: the select only changes this row's draft, and the row's button sends it (WCAG 3.2.2: browsing
 * the options with the arrow keys changes nothing). The select is never `disabled`; the button waits with
 * `aria-disabled` while the change is out, while the draft is the stored role, and after a change that worked until the
 * team is read again (the same value is not sent twice), and keeps the focus (2.4.3). A refused change puts the draft back
 * to the stored role, unless another value was chosen meanwhile.
 */
function RoleChange({
  label,
  member,
  busy,
  options,
  onChangeRole,
}: {
  label: string;
  member: MemberItem;
  busy: boolean;
  options: TeamRole[];
  onChangeRole: TeamViewProps['onChangeRole'];
}) {
  const { m } = useI18n();
  const t = m.teamSettings;
  const [draft, setDraft] = useState<TeamRole | null>(null);
  // The value of a change that worked, until the team is read again (each reload gives a new `member`)
  const [sent, setSent] = useState<TeamRole | null>(null);
  // A reload forgets the sent value. The draft goes when the stored role changed (the reload after a change, or someone
  // else's change), or when it is the value that was sent (the reload has the answer, whatever role it says); a draft
  // that was not sent stays through a reload that did not change this row
  const [seen, setSeen] = useState(member);
  if (seen !== member) {
    setSeen(member);
    setSent(null);
    if (seen.role !== member.role || draft === sent) setDraft(null);
  }
  const value = draft ?? member.role;
  const { busy: sending, run } = useBusyAction();
  const waiting = sending || busy;
  const unchanged = value === member.role || value === sent;
  return (
    <div className="flex items-center gap-2">
      <select
        aria-label={format(t.roleOf, { name: label })}
        className={`${SELECT_INLINE} min-w-32`}
        value={value}
        onChange={e => setDraft(e.target.value as TeamRole)}
      >
        {options.map(r => (
          <option key={r} value={r}>
            {t.roles[r]}
          </option>
        ))}
      </select>
      <button
        type="button"
        className={`${BTN} whitespace-nowrap`}
        aria-label={format(waiting ? t.roleChangingLabel : t.roleChangeLabel, {
          name: label,
        })}
        aria-disabled={waiting || unchanged || undefined}
        onClick={e => {
          if (waiting || unchanged) return;
          void run(async () => {
            if (await onChangeRole(member, value)) setSent(value);
            // (a value chosen while this one was out stays)
            else setDraft(d => (d === value ? null : d));
          }, e);
        }}
      >
        {waiting ? t.roleChanging : t.roleChange}
      </button>
    </div>
  );
}

function MembersSection({
  detail,
  role,
  userId,
  locale,
  notices,
  busy,
  onDialog,
  onChangeRole,
  headingRef,
}: TeamViewProps & {
  detail: TeamDetail;
  role: TeamRole | null;
  locale: Locale;
  headingRef?: RefObject<HTMLHeadingElement | null>;
}) {
  const { m } = useI18n();
  const t = m.teamSettings;
  const id = useId();
  const manager = canRename(role);
  const options = assignableRoles(role);
  return (
    <Section
      title={t.membersTitle}
      headingId={`${id}-h`}
      {...(headingRef ? { headingRef } : {})}
    >
      <Messages id={`${id}-err`} notice={notices.members} />
      {!manager && <Reason>{t.membersReadOnly}</Reason>}
      {manager && role !== 'OWNER' && <Reason>{t.ownerOnly}</Reason>}
      {manager && <Reason>{t.selfRole}</Reason>}
      {detail.members.length === 0 ? (
        <p className="text-sm text-fg-muted">{t.membersEmpty}</p>
      ) : (
        <div
          role="region"
          aria-labelledby={`${id}-members-cap`}
          tabIndex={0}
          className={SCROLL_X}
        >
          <table className="w-full min-w-[40rem] border-y border-line">
            <caption id={`${id}-members-cap`} className="sr-only">
              {format(t.membersCaption, {
                team: detail.name,
                count: detail.members.length,
              })}
            </caption>
            <thead>
              <tr className="border-b border-line">
                <th scope="col" className={TH}>
                  {t.colName}
                </th>
                <th scope="col" className={TH}>
                  {t.colEmail}
                </th>
                <th scope="col" className={TH}>
                  {t.colRole}
                </th>
                <th scope="col" className={TH}>
                  {t.colJoined}
                </th>
                <th scope="col" className={TH}>
                  {t.colActions}
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {detail.members.map(member => {
                const self = member.userId === userId;
                const label = member.name ?? member.email;
                const changeable = !self && canChangeRole(role, member.role);
                const removable = canRemoveMember(role, member.role, self);
                return (
                  <tr key={member.id}>
                    <th
                      scope="row"
                      className={`${TD} text-left font-medium text-fg`}
                    >
                      {member.name ?? (
                        <span className="text-fg-muted">{t.noName}</span>
                      )}
                      {self && (
                        <span className="ml-2 text-xs font-normal text-fg-muted">
                          ({t.you})
                        </span>
                      )}
                    </th>
                    <td className={`${TD} break-all text-fg`}>
                      {member.email}
                    </td>
                    <td className={TD}>
                      {changeable ? (
                        <RoleChange
                          label={label}
                          member={member}
                          busy={busy.has(`role:${member.id}`)}
                          options={ROLES.filter(
                            r => options.includes(r) || r === member.role
                          )}
                          onChangeRole={onChangeRole}
                        />
                      ) : (
                        <span
                          className="text-fg"
                          title={self && manager ? t.selfRole : undefined}
                        >
                          {t.roles[member.role]}
                        </span>
                      )}
                    </td>
                    <td className={`${TD} whitespace-nowrap text-fg`}>
                      {formatDate(member.joinedAt, locale)}
                    </td>
                    <td className={TD}>
                      {removable ? (
                        <button
                          type="button"
                          className={BTN}
                          aria-label={
                            self
                              ? format(t.leaveAria, { team: detail.name })
                              : format(t.removeAria, { name: label })
                          }
                          onClick={() =>
                            onDialog({ type: 'remove', member, self })
                          }
                        >
                          {self ? t.leave : t.remove}
                        </button>
                      ) : (
                        <span className="text-xs text-fg-muted">
                          {t.noActions}
                        </span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Section>
  );
}

function InviteSection({
  detail,
  role,
  notices,
  busy,
  onInvite,
}: TeamViewProps & { detail: TeamDetail; role: TeamRole | null }) {
  const { m } = useI18n();
  const t = m.teamSettings;
  const id = useId();
  const [email, setEmail] = useState('');
  const [invitedRole, setInvitedRole] = useState<TeamRole>('MEMBER');
  const error = notices.invite?.kind === 'error';
  // One invitation at a time, and the button keeps the focus while it is sent (aria-disabled, WCAG 2.4.3)
  const { busy: sending, run } = useBusyAction();
  const inviting = sending || busy.has('invite');
  if (!canInvite(role))
    return (
      <Section title={t.inviteTitle} headingId={`${id}-h`}>
        <Reason>{t.inviteReadOnly}</Reason>
      </Section>
    );
  return (
    <Section title={t.inviteTitle} headingId={`${id}-h`}>
      <form
        noValidate
        className="max-w-md space-y-3"
        onSubmit={e => {
          e.preventDefault();
          void run(async () => {
            if (await onInvite(email, invitedRole)) setEmail('');
          });
        }}
      >
        <div>
          <label htmlFor={`${id}-email`} className={LABEL}>
            {t.inviteEmail}
          </label>
          <input
            id={`${id}-email`}
            type="email"
            value={email}
            onChange={e => setEmail(e.target.value)}
            autoComplete="off"
            aria-invalid={error || undefined}
            aria-describedby={`${id}-hint${error ? ` ${id}-err` : ''}`}
            className={`${INPUT} mt-1`}
          />
          <p id={`${id}-hint`} className={HINT}>
            {t.inviteHint}
          </p>
        </div>
        <div>
          <label htmlFor={`${id}-role`} className={LABEL}>
            {t.inviteRole}
          </label>
          <select
            id={`${id}-role`}
            value={invitedRole}
            onChange={e => setInvitedRole(e.target.value as TeamRole)}
            className={`${SELECT_INLINE} mt-1`}
          >
            {assignableRoles(role).map(r => (
              <option key={r} value={r}>
                {t.roles[r]}
              </option>
            ))}
          </select>
        </div>
        <button
          type="submit"
          aria-disabled={inviting || undefined}
          className={BTN_PRIMARY}
        >
          {inviting ? t.inviteSending : t.inviteSend}
        </button>
        <Messages id={`${id}-err`} notice={notices.invite} />
      </form>
    </Section>
  );
}

/** The two buttons of a pending invitation: both wait while either is running */
function PendingActions({
  invitation,
  busy,
  resending,
  heldRef,
  onAction,
}: {
  invitation: InvitationItem;
  busy: boolean;
  resending: boolean;
  /** The button that was pressed (the section gives the focus back to it, or to its heading, when the answer is in) */
  heldRef: { current: HTMLElement | null };
  onAction: TeamViewProps['onInvitationAction'];
}) {
  const { m } = useI18n();
  const t = m.teamSettings;
  return (
    <span className="flex gap-2">
      <button
        type="button"
        disabled={busy}
        aria-label={format(t.pendingResendLabel, { email: invitation.email })}
        onClick={e => {
          heldRef.current = e.currentTarget;
          onAction('resend', invitation);
        }}
        className={BTN}
      >
        {resending ? t.pendingResending : t.pendingResend}
      </button>
      <button
        type="button"
        disabled={busy}
        aria-label={format(t.pendingCancelLabel, { email: invitation.email })}
        onClick={e => {
          heldRef.current = e.currentTarget;
          onAction('cancel', invitation);
        }}
        className={BTN_DANGER}
      >
        {t.pendingCancel}
      </button>
    </span>
  );
}

function PendingSection({
  detail,
  role,
  locale,
  notices,
  busy,
  onInvitationAction,
}: TeamViewProps & {
  detail: TeamDetail;
  role: TeamRole | null;
  locale: Locale;
}) {
  const { m } = useI18n();
  const t = m.teamSettings;
  const id = useId();
  // The two buttons of a row stay `disabled` while either runs (what the screen's tests pin), which drops the focus to
  // the page: when the answer is in it goes back to the button that was pressed, or to the heading when the row is gone
  // (a cancelled invitation leaves the list) (WCAG 2.4.3)
  const heldRef = useRef<HTMLElement | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const running = [...busy].some(
    k => k.startsWith('resend:') || k.startsWith('cancel:')
  );
  useRestoreFocus(running, heldRef, headingRef);
  if (detail.invitations.length === 0) {
    // the last invitation was just cancelled: the answer stays until the next change
    return notices.pending ? (
      <Section
        title={t.pendingTitle}
        headingId={`${id}-h`}
        headingRef={headingRef}
      >
        <Messages id={`${id}-err`} notice={notices.pending} />
      </Section>
    ) : null;
  }
  return (
    <Section
      title={t.pendingTitle}
      headingId={`${id}-h`}
      headingRef={headingRef}
    >
      <div
        role="region"
        aria-labelledby={`${id}-pending-cap`}
        tabIndex={0}
        className={SCROLL_X}
      >
        <table className="w-full min-w-[28rem] border-y border-line">
          <caption id={`${id}-pending-cap`} className="sr-only">
            {format(t.pendingCaption, {
              team: detail.name,
              count: detail.invitations.length,
            })}
          </caption>
          <thead>
            <tr className="border-b border-line">
              <th scope="col" className={TH}>
                {t.colEmail}
              </th>
              <th scope="col" className={TH}>
                {t.colRole}
              </th>
              <th scope="col" className={TH}>
                {t.colExpires}
              </th>
              <th scope="col" className={TH}>
                <span className="sr-only">{t.colActions}</span>
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {detail.invitations.map(inv => (
              <tr key={inv.id}>
                <th
                  scope="row"
                  className={`${TD} break-all font-medium text-fg`}
                >
                  {inv.email}
                </th>
                <td className={`${TD} text-fg`}>{t.roles[inv.role]}</td>
                <td className={`${TD} whitespace-nowrap text-fg`}>
                  {formatDate(inv.expiresAt, locale)}
                </td>
                <td className={`${TD} whitespace-nowrap`}>
                  {canChangeRole(role, inv.role) && (
                    <PendingActions
                      invitation={inv}
                      busy={
                        busy.has(`resend:${inv.id}`) ||
                        busy.has(`cancel:${inv.id}`)
                      }
                      resending={busy.has(`resend:${inv.id}`)}
                      heldRef={heldRef}
                      onAction={onInvitationAction}
                    />
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Messages id={`${id}-err`} notice={notices.pending} />
    </Section>
  );
}

function CreateSection({
  notice,
  busy,
  buttonRef,
  formRef,
  onCreate,
}: {
  notice?: Notice;
  busy: boolean;
  /** The screen watches this button (it goes with the screen's reload after a team is created) */
  buttonRef: RefObject<HTMLButtonElement | null>;
  formRef: RefObject<HTMLFormElement | null>;
  onCreate: (name: string, slug: string) => Promise<boolean>;
}) {
  const { m } = useI18n();
  const t = m.teamSettings;
  const id = useId();
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const error = notice?.kind === 'error';
  // One creation at a time, and the button keeps the focus while it runs (aria-disabled, WCAG 2.4.3)
  const { busy: sending, run } = useBusyAction();
  const creating = busy || sending;
  return (
    <Section title={t.createTitle} headingId={`${id}-h`}>
      <form
        ref={formRef}
        noValidate
        className="max-w-md space-y-3"
        onSubmit={e => {
          e.preventDefault();
          void run(async () => {
            if (await onCreate(name, slug)) {
              setName('');
              setSlug('');
            }
          });
        }}
      >
        <div>
          <label htmlFor={`${id}-name`} className={LABEL}>
            {t.createName}
          </label>
          <input
            id={`${id}-name`}
            value={name}
            onChange={e => setName(e.target.value)}
            maxLength={100}
            autoComplete="off"
            aria-invalid={error || undefined}
            aria-describedby={error ? `${id}-err` : undefined}
            className={`${INPUT} mt-1`}
          />
        </div>
        <div>
          <label htmlFor={`${id}-slug`} className={LABEL}>
            {t.createSlug}
          </label>
          <input
            id={`${id}-slug`}
            value={slug}
            onChange={e => setSlug(e.target.value)}
            maxLength={50}
            autoComplete="off"
            spellCheck={false}
            aria-invalid={error || undefined}
            aria-describedby={`${id}-hint${error ? ` ${id}-err` : ''}`}
            className={`${INPUT} mt-1 font-mono`}
          />
          <p id={`${id}-hint`} className={HINT}>
            {t.createSlugHint}
          </p>
        </div>
        <button
          type="submit"
          ref={buttonRef}
          aria-disabled={creating || undefined}
          className={BTN_PRIMARY}
        >
          {creating ? t.creating : t.createSubmit}
        </button>
        <Messages id={`${id}-err`} notice={notice} />
      </form>
    </Section>
  );
}
