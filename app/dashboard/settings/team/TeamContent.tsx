'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useAuth } from '@/hooks/useAuth';
import { useI18n } from '@/app/lib/i18n/I18nProvider';
import { format } from '@/app/lib/i18n/messages';
import type { ActiveTeam } from '../../_shared/teams';
import { isAdminRole } from '../../navigation';
import { teamApi, type TeamApi, type TeamResult } from './api';
import TeamView from './TeamView';
import type { Notice, PendingDialog } from './TeamDialogs';
import {
  describeError,
  isEmail,
  isSlug,
  type InvitationItem,
  type MemberItem,
  type TeamDetail,
  type TeamRole,
} from './model';

export interface TeamContentProps {
  /** `?team=`: selected first when the user is an active member of it */
  preferredTeamId?: string | null;
  api?: TeamApi;
}

type Area =
  'page' | 'name' | 'members' | 'invite' | 'pending' | 'create' | 'dialog';
type Notices = Partial<Record<Area, Notice>>;

/**
 * The team management screen (data): the teams and the selected team's members come from the API, every change is
 * followed by a reload of the selected team (the API is the truth: a role changed elsewhere shows up), and a refusal
 * is shown as the text of the API's answer, translated.
 */
export default function TeamContent({
  preferredTeamId = null,
  api = teamApi,
}: TeamContentProps) {
  const { m } = useI18n();
  const t = m.teamSettings;
  const { user } = useAuth();
  const userId = user?.id ?? null;
  const canCreate = isAdminRole(user?.role);

  const [state, setState] = useState<'loading' | 'error' | 'ready'>('loading');
  const [teams, setTeams] = useState<ActiveTeam[]>([]);
  const [teamId, setTeamId] = useState<string | null>(null);
  const [detail, setDetail] = useState<TeamDetail | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [notices, setNotices] = useState<Notices>({});
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [dialog, setDialog] = useState<PendingDialog | null>(null);

  const gone = useRef(new Set<string>());
  const preferred = useRef<string | null>(preferredTeamId);
  const latest = useRef(api);
  useEffect(() => {
    latest.current = api;
  });

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    (async () => {
      const client = latest.current;
      if (!teamId) {
        const list = await client.listTeams(signal);
        if (signal.aborted) return;
        if (!list.ok) return setState('error');
        const usable = list.data.filter(x => !gone.current.has(x.id));
        setTeams(usable);
        const id =
          usable.find(x => x.id === preferred.current)?.id ??
          usable[0]?.id ??
          null;
        if (!id) {
          setDetail(null);
          return setState('ready');
        }
        setTeamId(id);
        return; // runs again with the team selected
      }
      const result = await client.getTeam(teamId, signal);
      if (signal.aborted) return;
      if (!result.ok) {
        if (result.status === 404) {
          gone.current.add(teamId);
          setTeamId(null);
          return;
        }
        return setState('error');
      }
      setDetail(result.data);
      setState('ready');
    })().catch(() => {
      if (!signal.aborted) setState('error');
    });
    return () => controller.abort();
  }, [teamId, attempt]);

  const reload = useCallback(() => setAttempt(n => n + 1), []);
  const retry = () => {
    setState('loading');
    reload();
  };
  const selectTeam = (id: string) => {
    preferred.current = id;
    setNotices({});
    setState('loading');
    setTeamId(id);
  };
  /** Back to the list (a team was created, deleted or left): the next run lists the teams again */
  const relist = (preferId: string | null) => {
    preferred.current = preferId;
    setDetail(null);
    setState('loading');
    setTeamId(null);
  };

  const setNotice = (area: Area, notice: Notice | undefined) =>
    setNotices(prev => ({ ...prev, [area]: notice }));
  const fail = (area: Area, r: Extract<TeamResult<unknown>, { ok: false }>) => {
    // A team that is gone for this user: the list is read again
    setNotice(area, { kind: 'error', text: describeError(r, t.errors) });
    if (r.status === 404) reload();
  };
  const withBusy = async <T,>(key: string, fn: () => Promise<T>) => {
    setBusy(prev => new Set(prev).add(key));
    try {
      return await fn();
    } finally {
      setBusy(prev => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }
  };

  const rename = (name: string) =>
    withBusy('name', async () => {
      if (!detail) return;
      const trimmed = name.trim();
      if (trimmed.length < 2 || trimmed.length > 100)
        return setNotice('name', { kind: 'error', text: t.nameInvalid });
      const r = await latest.current.rename(detail.id, trimmed);
      if (r.ok === false) return fail('name', r);
      setTeams(prev =>
        prev.map(x => (x.id === detail.id ? { ...x, name: trimmed } : x))
      );
      setNotice('name', { kind: 'ok', text: t.nameSaved });
      reload();
    });

  const invite = (email: string, role: TeamRole) =>
    withBusy('invite', async () => {
      if (!detail) return false;
      const address = email.trim();
      if (!isEmail(address)) {
        setNotice('invite', { kind: 'error', text: t.inviteInvalid });
        return false;
      }
      const r = await latest.current.invite(detail.id, address, role);
      if (r.ok === false) {
        fail('invite', r);
        return false;
      }
      setNotice('invite', {
        kind: 'ok',
        text: format(t.inviteSent, { email: address }),
      });
      reload();
      return true;
    });

  /** Resend or cancel: one flow (the key tells which is running, and the row's two buttons wait for either) */
  const actOnInvitation = (
    action: 'resend' | 'cancel',
    invitation: InvitationItem
  ) =>
    withBusy(`${action}:${invitation.id}`, async () => {
      if (!detail) return;
      const r = await (action === 'resend'
        ? latest.current.resendInvitation(detail.id, invitation.id)
        : latest.current.cancelInvitation(detail.id, invitation.id));
      if (r.ok === false) {
        fail('pending', r);
        reload(); // a closed invitation leaves the list
        return;
      }
      setNotice('pending', {
        kind: 'ok',
        text: format(
          action === 'resend' ? t.pendingResent : t.pendingCancelled,
          { email: invitation.email }
        ),
      });
      reload();
    });

  const changeRole = (member: MemberItem, role: TeamRole) =>
    withBusy(`role:${member.id}`, async () => {
      if (!detail || role === member.role) return false;
      const r = await latest.current.changeRole(detail.id, member.id, role);
      if (r.ok === false) {
        fail('members', r);
        reload(); // the stored role is read again (the row puts its draft back to it)
        return false;
      }
      setNotice('members', {
        kind: 'ok',
        text: format(t.roleChanged, {
          name: member.name ?? member.email,
          role: t.roles[role],
        }),
      });
      reload();
      return true;
    });

  const confirmRemove = (member: MemberItem) =>
    withBusy('dialog', async () => {
      if (!detail) return;
      const self = member.userId === userId;
      const r = await latest.current.removeMember(detail.id, member.id);
      if (r.ok === false) return fail('dialog', r);
      setDialog(null);
      if (self) {
        gone.current.add(detail.id);
        relist(null);
        setNotice('page', {
          kind: 'ok',
          text: format(t.left, { team: detail.name }),
        });
        return;
      }
      setNotice('members', {
        kind: 'ok',
        text: format(t.removed, { name: member.name ?? member.email }),
      });
      reload();
    });

  const createTeam = (name: string, slug: string) =>
    withBusy('create', async () => {
      const trimmed = name.trim();
      if (trimmed.length < 2 || trimmed.length > 100) {
        setNotice('create', { kind: 'error', text: t.nameInvalid });
        return false;
      }
      if (!isSlug(slug)) {
        setNotice('create', { kind: 'error', text: t.createSlugInvalid });
        return false;
      }
      const r = await latest.current.createTeam(trimmed, slug);
      if (r.ok === false) {
        fail('create', r);
        return false;
      }
      setNotices({
        page: {
          kind: 'ok',
          text: format(t.created, { team: r.data.name }),
        },
      });
      relist(r.data.id);
      return true;
    });

  const confirmDelete = () =>
    withBusy('dialog', async () => {
      if (!detail) return;
      const r = await latest.current.deleteTeam(detail.id);
      if (r.ok === false) return fail('dialog', r);
      setDialog(null);
      gone.current.add(detail.id);
      relist(null);
      setNotices({
        page: { kind: 'ok', text: format(t.deleted, { team: detail.name }) },
      });
    });

  const openDialog = (next: PendingDialog | null) => {
    setNotice('dialog', undefined);
    setDialog(next);
  };

  return (
    <TeamView
      state={state}
      teams={teams}
      teamId={teamId}
      onTeamChange={selectTeam}
      onRetry={retry}
      detail={detail}
      userId={userId}
      canCreate={canCreate}
      notices={notices}
      busy={busy}
      dialog={dialog}
      onDialog={openDialog}
      onRename={rename}
      onInvite={invite}
      onInvitationAction={actOnInvitation}
      onChangeRole={changeRole}
      onConfirmRemove={confirmRemove}
      onCreate={createTeam}
      onConfirmDelete={confirmDelete}
    />
  );
}
