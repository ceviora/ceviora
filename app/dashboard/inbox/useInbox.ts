'use client';

import type { ActionOutcome } from '../_shared/action-outcome';
import { useEffect, useRef, useState } from 'react';
import type { ApiResult } from '../_shared/http';
import {
  failure,
  useTeamSelection,
  type LoadState,
  type Team,
} from '../useTeamSelection';
import type { IncidentItem } from '../vendors/model';
import {
  inboxApi,
  type FindingAckResult,
  type InboxApi,
  type ProjectCount,
  type ProjectRef,
} from './api';
import { findingGroupKey, type FindingItem, type WorkflowItem } from './model';

export type { LoadState };

interface TeamInbox {
  findings: FindingItem[];
  truncated: boolean;
  /** Where the next page of findings starts; null on the last page. */
  nextCursor: string | null;
  limit: number;
  findingCounts: { malicious: number; vulnerable: number };
  /** The counts per project, from the server (not cut by the page limit). */
  byProject: ProjectCount[] | null;
  /** The team's projects (zero-finding ones too); null when not asked for (`withProjects`) or the read failed. */
  projects: ProjectRef[] | null;
  /** The list was asked for and could not be read: whether the projects are checked is not known, so no "all clear". */
  projectsFailed?: boolean;
  incidents: IncidentItem[];
  /** The server cut the open incidents at its limit: the newest are listed, older ones are not */
  incidentsTruncated: boolean;
  /** The list `incidents` was read as: with the acknowledged ones. The screen's toggle changes before the new list arrives. */
  incidentsIncludeDone: boolean;
  /** The high / critical workflow findings that appeared after the install (ADR-0028). */
  workflow: WorkflowItem[];
  /** The flag is off and the team has the check on: the inbox says the workflow check is stopped. */
  workflowStopped: boolean;
  /** The workflow findings could not be read: the rest is shown, and the inbox must not say "all clear". */
  workflowFailed: boolean;
  workflowTruncated: boolean;
  setup: { projects: number; vendors: number } | null;
  /** No notice of a new finding is sent in this environment: only the screens show it */
  noticesOff?: boolean;
  /** The team has vendors, and breaches are not looked for at some or all of them */
  vendorWatchOff?: boolean;
  /** The same, whether or not the team has vendors: adding one would not bring a notice */
  vendorCheckOff?: boolean;
}

export interface InboxData extends Omit<TeamInbox, 'setup'> {
  state: LoadState;
  teams: Team[];
  teamId: string | null;
  selectTeam: (id: string) => void;
  /** Only loaded with `withSetup`: how many projects / vendors the team has (for the first-steps hints). */
  setup: TeamInbox['setup'];
  retry: () => void;
  /** Adds the next page of findings to the list (no-op without a next page or while one is loading). */
  loadMore: () => void;
  loadingMore: boolean;
  loadMoreFailed: boolean;
  /** Resolves true on success; a failure carries its HTTP status so the list can say why */
  acknowledge: (noticeId: string) => Promise<ActionOutcome>;
  acknowledgeFinding: (findingId: string) => Promise<FindingAckResult>;
}

const setupOf = (
  counted: ApiResult<number> | null,
  list: ApiResult<ProjectRef[]> | null,
  vendors: ApiResult<number> | null
): TeamInbox['setup'] => {
  const projects = counted?.ok
    ? counted.data
    : list?.ok
      ? list.data.length
      : null;
  return projects !== null && vendors?.ok
    ? { projects, vendors: vendors.data }
    : null;
};

/** A restore or a page read stops after this many pages (a guard against a cursor that never ends). */
const MAX_RESTORE_PAGES = 50;

const EMPTY: TeamInbox = {
  findings: [],
  truncated: false,
  nextCursor: null,
  limit: 0,
  findingCounts: { malicious: 0, vulnerable: 0 },
  byProject: null,
  projects: null,
  incidents: [],
  incidentsTruncated: false,
  incidentsIncludeDone: false,
  workflow: [],
  workflowStopped: false,
  workflowFailed: false,
  workflowTruncated: false,
  setup: null,
};

/**
 * The findings and vendor incidents of the selected team (useTeamSelection picks the team). Incidents are the open
 * notices only (read by the server whatever their age), or every incident of the team's vendors with `includeDone`.
 * Read again when the tab becomes visible, so an overview left open does not keep showing an old all-clear (TPA-7).
 */
export function useInbox({
  api = inboxApi,
  preferredTeamId = null,
  withSetup = false,
  withProjects = false,
  includeDone = false,
}: {
  api?: InboxApi;
  preferredTeamId?: string | null;
  withSetup?: boolean;
  /** Also read the team's project list (the overview's per-project table). */
  withProjects?: boolean;
  includeDone?: boolean;
} = {}): InboxData {
  const selection = useTeamSelection<TeamInbox>({
    preferredTeamId,
    listTeams: signal => api.listTeams(signal),
    load: async (teamId, signal): Promise<ApiResult<TeamInbox>> => {
      const [fin, inc, projects, vendors, wf, projectList] = await Promise.all([
        api.listFindings(teamId, signal),
        includeDone
          ? api.listIncidents(teamId, signal)
          : api.listOpenIncidents(teamId, signal),
        // The project list also gives the count: one read of /api/supply-chain/projects, not two
        withSetup && !(withProjects && api.listProjects)
          ? api.countProjects(teamId, signal)
          : null,
        withSetup ? api.countVendors(teamId, signal) : null,
        api.listWorkflowFindings(teamId, signal),
        withProjects && api.listProjects
          ? api.listProjects(teamId, signal)
          : null,
      ]);
      if (!fin.ok) return failure(fin);
      if (!inc.ok) return failure(inc);
      // A failed read of the workflow findings does not take the rest down (the screen says it failed, and says no
      // "all clear": a missing answer is not an empty one)
      return {
        ok: true,
        status: 200,
        data: {
          findings: fin.data.findings,
          truncated: fin.data.truncated,
          nextCursor: fin.data.nextCursor,
          limit: fin.data.limit,
          findingCounts: fin.data.counts,
          byProject: fin.data.byProject ?? null,
          // The names are a convenience too: without them the table lists only projects that have findings
          projects: projectList?.ok ? projectList.data : null,
          projectsFailed: projectList !== null && !projectList.ok,
          incidents: inc.data.incidents,
          incidentsTruncated: inc.data.truncated,
          incidentsIncludeDone: includeDone,
          workflow: wf.ok ? wf.data.findings : [],
          workflowStopped: wf.ok ? wf.data.stopped : false,
          workflowFailed: !wf.ok,
          workflowTruncated: wf.ok ? wf.data.truncated : false,
          // The hints are a convenience: a failure there does not hide the inbox
          setup: setupOf(projects, projectList, vendors),
          noticesOff: fin.data.noticesOff === true,
          vendorWatchOff:
            inc.data.watchOff === true && inc.data.noVendors !== true,
          vendorCheckOff: inc.data.watchOff === true,
        },
      };
    },
  });
  const { reload } = selection;

  // "Show acknowledged" reads another list: load again when it changes (not on the first render)
  const shownDone = useRef(includeDone);
  useEffect(() => {
    if (shownDone.current === includeDone) return;
    shownDone.current = includeDone;
    reload();
  }, [includeDone, reload]);

  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible') reload();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [reload]);

  // The pages after the first one. Tied to the load they continue (`base`): a new load (reload, team change,
  // "show acknowledged", acknowledging) is a new object, which drops the extra pages and the cursor. A reload of the
  // same team (tab visible again, after an acknowledgement) reads the same number of extra findings again, so the
  // pages the user opened do not disappear (see `restore` below).
  const base = selection.data;
  const [more, setMore] = useState<{
    base: TeamInbox | null;
    findings: FindingItem[];
    nextCursor: string | null;
    loading: boolean;
    failed: boolean;
  } | null>(null);
  const current = more && more.base === base ? more : null;
  const latestBase = useRef(base);
  // `includeDone` is that of the load `base` came from (not the current one: it changes before the reload arrives)
  const opened = useRef({
    teamId: null as string | null,
    includeDone,
    count: 0,
  });
  const data = base ?? EMPTY;
  const teamId = selection.teamId;
  const nextCursor = current ? current.nextCursor : data.nextCursor;

  // Reads pages one after another (not in parallel: each cursor comes from the page before) until `until` extra
  // findings are known or the last page is read. A result for a list that was reloaded meanwhile is dropped.
  const readPages = async (
    b: TeamInbox,
    tid: string,
    known: FindingItem[],
    start: string,
    until: number
  ) => {
    let found = known;
    let cursor: string | null = start;
    const state = (loading: boolean, failed: boolean) => ({
      base: b,
      findings: found,
      nextCursor: cursor,
      loading,
      failed,
    });
    setMore(state(true, false));
    try {
      for (let pages = 0; pages < MAX_RESTORE_PAGES; pages++) {
        const result = await api.listFindings(tid, undefined, cursor);
        if (latestBase.current !== b) return;
        if (!result.ok) return setMore(state(false, true));
        const seen = new Set([...b.findings, ...found].map(findingGroupKey));
        found = [
          ...found,
          ...result.data.findings.filter(f => !seen.has(findingGroupKey(f))),
        ];
        cursor = result.data.nextCursor;
        if (cursor === null || found.length >= until) break;
      }
      setMore(state(false, false));
    } catch {
      if (latestBase.current === b) setMore(state(false, true));
    }
  };

  useEffect(() => {
    latestBase.current = base;
    if (current)
      opened.current = {
        ...opened.current,
        teamId,
        count: current.findings.length,
      };
  });

  useEffect(() => {
    if (current) return;
    // A new load of the same team: read again as many extra findings as were open
    const was = opened.current;
    opened.current = { teamId, includeDone, count: 0 };
    if (
      base &&
      teamId &&
      base.nextCursor &&
      was.count > 0 &&
      was.teamId === teamId &&
      was.includeDone === includeDone
    )
      void readPages(base, teamId, [], base.nextCursor, was.count);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only a new load (base) starts a restore
  }, [base]);

  const loadMore = () => {
    if (!teamId || !base || !nextCursor || current?.loading) return;
    const known = current?.findings ?? [];
    void readPages(base, teamId, known, nextCursor, known.length + 1);
  };
  return {
    ...data,
    findings: current ? [...data.findings, ...current.findings] : data.findings,
    nextCursor,
    truncated: nextCursor !== null,
    loadMore,
    loadingMore: current?.loading ?? false,
    loadMoreFailed: current?.failed ?? false,
    state: selection.state,
    teams: selection.teams,
    teamId,
    selectTeam: selection.select,
    retry: selection.retry,
    acknowledge: async noticeId => {
      if (!teamId) return false;
      const result = await api.acknowledge(teamId, noticeId);
      if (result.ok) reload();
      return { ok: result.ok, status: result.status };
    },
    acknowledgeFinding: async findingId => {
      if (!teamId) return 'failed';
      const result = await api.acknowledgeFinding(teamId, findingId);
      if (result === 'ok') reload();
      return result;
    },
  };
}
