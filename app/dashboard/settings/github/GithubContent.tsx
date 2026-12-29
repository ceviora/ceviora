'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useI18n } from '@/app/lib/i18n/I18nProvider';
import type { ApiResult } from '../../_shared/http';
import type { InstallFlow } from '@/app/lib/github/install';
import { failure, useTeamSelection } from '../../useTeamSelection';
import { githubApi, type GithubApi } from './api';
import GithubView from './GithubView';
import {
  RESULT_PARAM,
  hasPendingWork,
  type ConnectionItem,
  type RepositoryItem,
  type ResultCode,
  type TeamRole,
} from './model';

export interface GithubContentProps {
  /** `?team=`: selected first when the user is an active member of it (anything else is ignored) */
  preferredTeamId?: string | null;
  /** `?github_install=` after the install callback (already checked against the known codes) */
  result?: ResultCode | null;
  /** `?installation=`: Ceviora's id of the installation that was just connected (only used to name its account) */
  installationRowId?: string | null;
  /** The App is set up in this environment (read on the server); false shows the notice from the start */
  configured?: boolean;
  api?: GithubApi;
  /** Sends the browser to GitHub (replaced in tests) */
  navigate?: (url: string) => void;
}

interface TeamConnections {
  role: TeamRole | null;
  connections: ConnectionItem[];
}

/** While the worker has work to do the screen asks again, this often and this many times (then the button does it). */
export const POLL_MS = 15_000;
export const POLL_MAX = 20;

const goTo = (url: string) => window.location.assign(url);

/** Drops `github_install` from the address bar once it has been read (the other parameters stay). */
function cleanUrl() {
  try {
    const url = new URL(window.location.href);
    if (!url.searchParams.has(RESULT_PARAM)) return;
    url.searchParams.delete(RESULT_PARAM);
    url.searchParams.delete('installation');
    window.history.replaceState(
      window.history.state,
      '',
      `${url.pathname}${url.search}${url.hash}`
    );
  } catch {
    /* an address bar that cannot be changed is not a reason to fail */
  }
}

/** The updaters of the per-row busy sets and message maps that the handlers below share (TDA-6). */
const withKey =
  (id: string) =>
  (prev: ReadonlySet<string>): ReadonlySet<string> =>
    new Set(prev).add(id);
const withoutKey =
  (id: string) =>
  (prev: ReadonlySet<string>): ReadonlySet<string> => {
    const next = new Set(prev);
    next.delete(id);
    return next;
  };
const withoutEntry =
  (id: string) =>
  <V,>(prev: ReadonlyMap<string, V>): ReadonlyMap<string, V> => {
    const next = new Map(prev);
    next.delete(id);
    return next;
  };
export default function GithubContent({
  preferredTeamId = null,
  result: initialResult = null,
  installationRowId = null,
  configured = true,
  api = githubApi,
  navigate = goTo,
}: GithubContentProps) {
  const { m } = useI18n();
  const t = m.github;
  const [result, setResult] = useState(initialResult);
  const roles = useRef(new Map<string, TeamRole>());

  useEffect(() => {
    if (initialResult) cleanUrl();
  }, [initialResult]);

  const selection = useTeamSelection<TeamConnections>({
    preferredTeamId,
    listTeams: async signal => {
      const list = await api.listTeams(signal);
      if (!list.ok) return failure(list);
      roles.current = new Map(list.data.map(x => [x.id, x.role]));
      return {
        ok: true,
        status: list.status,
        data: list.data.map(x => ({ id: x.id, name: x.name })),
      };
    },
    load: async (teamId, signal): Promise<ApiResult<TeamConnections>> => {
      const connections = await api.listConnections(teamId, signal);
      if (!connections.ok) return failure(connections);
      return {
        ok: true,
        status: 200,
        data: {
          role: roles.current.get(teamId) ?? null,
          connections: connections.data,
        },
      };
    },
  });
  const { teamId, reload } = selection;
  const loaded = selection.data;
  const connections = loaded?.connections ?? [];
  // The login is named only for the connection that this callback made (a hand-made URL names nobody)
  const connectedLogin =
    initialResult === 'connected' && installationRowId
      ? (connections.find(c => c.id === installationRowId)?.accountLogin ??
        null)
      : null;

  // Another team: what the previous team's actions left behind does not apply
  const [seenTeam, setSeenTeam] = useState(teamId);
  const [starting, setStarting] = useState(false);
  const [notConfigured, setNotConfigured] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  // Which team the message belongs to: another team's refusal is not shown on this one
  const [toggleFailure, setToggleFailure] = useState<{
    teamId: string | null;
    text: string;
  } | null>(null);
  const toggleError =
    toggleFailure && toggleFailure.teamId === teamId
      ? toggleFailure.text
      : null;
  const [busyRepos, setBusyRepos] = useState<ReadonlySet<string>>(new Set());
  const [busyScans, setBusyScans] = useState<ReadonlySet<string>>(new Set());
  const [scanErrors, setScanErrors] = useState<ReadonlyMap<string, string>>(
    new Map()
  );
  const [busyLists, setBusyLists] = useState<ReadonlySet<string>>(new Set());
  const [listMessages, setListMessages] = useState<
    ReadonlyMap<string, { text: string; error: boolean; stopped?: boolean }>
  >(new Map());
  // Installations whose list was requested here: their wait is followed even when hasPendingWork does not count them
  // (a suspended installation, which the worker lists too)
  const [requestedLists, setRequestedLists] = useState<ReadonlySet<string>>(
    new Set()
  );
  if (seenTeam !== teamId) {
    setSeenTeam(teamId);
    setStartError(null);
  }

  // The worker picks up the marks about once a minute: look again while something is waiting
  const pending = loaded
    ? hasPendingWork(connections) ||
      connections.some(
        c => requestedLists.has(c.id) && c.repositoriesSyncPending
      )
    : false;
  const polls = useRef(0);
  // Bumped by a press of "refresh" or "fetch again": a polling that used up its rounds starts over
  const [pollEpoch, setPollEpoch] = useState(0);
  useEffect(() => {
    if (!pending) {
      polls.current = 0;
      return;
    }
    const timer = setInterval(() => {
      if (polls.current >= POLL_MAX) return clearInterval(timer);
      polls.current += 1;
      reload();
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [pending, reload, pollEpoch]);

  // The wait of the button ends when a load lands: `loaded` is then another object
  const [waitingFrom, setWaitingFrom] = useState<TeamConnections | null>(null);
  const refreshing = waitingFrom !== null && waitingFrom === loaded;
  const onRefresh = useCallback(() => {
    polls.current = 0;
    setPollEpoch(n => n + 1);
    setWaitingFrom(loaded);
    reload();
  }, [reload, loaded]);

  async function onConnect(flow: InstallFlow) {
    if (!teamId || starting) return;
    setStarting(true);
    setStartError(null);
    const started = await api.startInstall(teamId, flow);
    if (started.ok) {
      navigate(started.data.url);
      return; // the page is leaving: the button stays disabled
    }
    setStarting(false);
    if (started.code === 'NOT_CONFIGURED') return setNotConfigured(true);
    setStartError(started.status === 403 ? t.startForbidden : t.startFailed);
  }

  async function onToggle(repo: RepositoryItem, enabled: boolean) {
    if (busyRepos.has(repo.id)) return;
    const requestTeam = teamId;
    setBusyRepos(withKey(repo.id));
    setToggleFailure(null);
    const done = await api.setEnabled(repo.id, enabled);
    if (!done.ok) {
      setToggleFailure({
        teamId: requestTeam,
        text:
          done.code === 'PROJECT_DELETED'
            ? t.toggleProjectDeleted
            : done.code === 'INSTALLATION_REMOVED'
              ? t.toggleRemoved
              : t.toggleFailed,
      });
    }
    // Reload either way: a refusal means the screen's picture of the repository is stale
    reload();
    setBusyRepos(withoutKey(repo.id));
  }

  // A second press cannot arrive: the button is disabled while busy, and the server sets the mark only once anyway
  async function onRequestList(connection: ConnectionItem) {
    setBusyLists(withKey(connection.id));
    setListMessages(withoutEntry(connection.id));
    const done = await api.requestRepositoryList(connection.id);
    if (!done.ok) {
      const text =
        done.code === 'INSTALLATION_REMOVED'
          ? t.requestListRemoved
          : done.code === 'SYNC_STOPPED'
            ? t.requestListStopped
            : done.status === 403
              ? t.requestListForbidden
              : t.requestListFailed;
      setListMessages(prev =>
        new Map(prev).set(connection.id, {
          text,
          error: true,
          stopped: done.code === 'SYNC_STOPPED',
        })
      );
    } else {
      setRequestedLists(withKey(connection.id));
      if (!done.data.requested)
        setListMessages(prev =>
          new Map(prev).set(connection.id, {
            text: t.requestListAlready,
            error: false,
          })
        );
    }
    // Reload either way: on success the card shows the wait, and polling follows it until the list lands
    polls.current = 0;
    setPollEpoch(n => n + 1);
    reload();
    setBusyLists(withoutKey(connection.id));
  }

  async function onWorkflowScan(connection: ConnectionItem, enable: boolean) {
    if (busyScans.has(connection.id)) return;
    setBusyScans(withKey(connection.id));
    setScanErrors(withoutEntry(connection.id));
    const done = await api.setWorkflowScan(connection.id, enable);
    if (!done.ok) {
      const g = t.workflow;
      const text =
        done.code === 'WORKFLOW_SCAN_STOPPED'
          ? g.refusedStopped
          : done.code === 'INSTALLATION_REMOVED'
            ? g.refusedRemoved
            : enable
              ? g.enableFailed
              : g.disableFailed;
      setScanErrors(prev => new Map(prev).set(connection.id, text));
    }
    // Reload either way: a refusal means the screen's picture of the installation is stale
    reload();
    setBusyScans(withoutKey(connection.id));
  }

  return (
    <GithubView
      state={selection.state}
      teams={selection.teams}
      teamId={teamId}
      onTeamChange={selection.select}
      onRetry={selection.retry}
      role={loaded?.role ?? null}
      connections={connections}
      result={result}
      connectedLogin={connectedLogin}
      onDismissResult={() => setResult(null)}
      starting={starting}
      notConfigured={!configured || notConfigured}
      startError={startError}
      onConnect={flow => void onConnect(flow)}
      busyRepos={busyRepos}
      toggleError={toggleError}
      onToggle={(repo, enabled) => void onToggle(repo, enabled)}
      refreshing={refreshing}
      onRefresh={onRefresh}
      busyScans={busyScans}
      scanErrors={scanErrors}
      onWorkflowScan={(c, enable) => void onWorkflowScan(c, enable)}
      listRequests={{
        onRequest: c => void onRequestList(c),
        busy: busyLists,
        messages: listMessages,
        requested: requestedLists,
      }}
    />
  );
}
