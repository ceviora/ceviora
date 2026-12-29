import {
  readCoverage,
  type ProjectCoverage,
} from '@/app/lib/supply-chain/coverage';
import { failureKind, type FailureKind } from '../_shared/action-outcome';
import { call, enc, type ApiResult } from '../_shared/http';
import { failure } from '../useTeamSelection';
import { vendorsApi, type VendorsApi } from '../vendors/api';
import type { IncidentItem } from '../vendors/model';
import type { FindingItem, WorkflowItem } from './model';
import { readWorkflowFindings } from './workflow-read';

export interface FindingsPage {
  findings: FindingItem[];
  /** More findings follow (the same as `nextCursor !== null`). */
  truncated: boolean;
  /** Pass to `listFindings` for the next page; null on the last page. */
  nextCursor: string | null;
  limit: number;
  /** Every finding that needs action, not cut by the limit. */
  counts: { malicious: number; vulnerable: number };
  /** The same counts per project (projects with nothing to do are not listed). Absent from an older server. */
  byProject?: ProjectCount[];
  /** No notice of a new finding is sent in this environment. Absent when notices are sent, and from an older server */
  noticesOff?: boolean;
}

export interface ProjectCount {
  projectId: string;
  malicious: number;
  vulnerable: number;
  /** The highest copied severity rank (4 to 1) of the vulnerable versions: an order key only, never shown (absent: unknown). */
  vulnerableSeverity?: number;
}

/** A project of the team, for the overview's per-project table. */
export interface ProjectRef {
  id: string;
  name: string;
  /** Absent in an answer of an older server */
  coverage?: ProjectCoverage;
  /** How many packages are checked; null: no lockfile was read yet. Absent in an answer of an older server */
  dependencyCount?: number | null;
  /** High and critical workflow findings that are not in the inbox; null: not being checked. Absent as above */
  workflowExisting?: number | null;
}

/**
 * The result of acknowledging a finding: done, the version is still in a lockfile (409: remove it first), or a failure
 * the user can act on (401 sign in again, 403 / 404 the permission or the finding is gone, 429 wait); anything else is
 * 'failed'.
 */
export type FindingAckResult =
  | 'ok'
  | 'still-installed'
  | 'unauthorized'
  | 'forbidden'
  | 'rate-limited'
  | 'failed';

const FINDING_FAILURE = {
  unauthorized: 'unauthorized',
  forbidden: 'forbidden',
  'rate-limited': 'rate-limited',
  other: 'failed',
} as const satisfies Record<FailureKind, FindingAckResult>;

/** The inbox reads the teams and incidents through the Vendors calls, and the findings of the team's projects. */
export interface InboxApi extends Pick<
  VendorsApi,
  'listTeams' | 'listIncidents' | 'acknowledge'
> {
  /** One page of findings; `cursor` is the `nextCursor` of the previous page (omit for the first). */
  listFindings(
    teamId: string,
    signal?: AbortSignal,
    cursor?: string
  ): Promise<ApiResult<FindingsPage>>;
  /** The team's notices nobody acknowledged, whatever their age (not cut by newer incidents). */
  listOpenIncidents(
    teamId: string,
    signal?: AbortSignal
  ): Promise<
    ApiResult<{
      incidents: IncidentItem[];
      truncated: boolean;
      /** Breaches are not looked for at some or all of the vendors */
      watchOff?: boolean;
      /** With `watchOff`: the team uses no vendor */
      noVendors?: boolean;
    }>
  >;
  acknowledgeFinding(
    teamId: string,
    findingId: string
  ): Promise<FindingAckResult>;
  /** The high / critical workflow findings that appeared after the install (ADR-0028 section 5). */
  listWorkflowFindings(
    teamId: string,
    signal?: AbortSignal
  ): Promise<ApiResult<WorkflowFindingsPage>>;
  countProjects(
    teamId: string,
    signal?: AbortSignal
  ): Promise<ApiResult<number>>;
  /** The team's projects (id, name), for the per-project overview. Optional: a caller that does not show it leaves it out. */
  listProjects?(
    teamId: string,
    signal?: AbortSignal
  ): Promise<ApiResult<ProjectRef[]>>;
  countVendors(
    teamId: string,
    signal?: AbortSignal
  ): Promise<ApiResult<number>>;
}

export interface WorkflowFindingsPage {
  /** False while the flag is off. */
  enabled: boolean;
  /** The flag is off and the team has an installation with the check on: only then is "the check is stopped" said. */
  stopped: boolean;
  findings: WorkflowItem[];
  truncated: boolean;
}

const isCount = (v: unknown): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0;

const readByProject = (v: unknown): ProjectCount[] =>
  Array.isArray(v)
    ? v.filter(
        (e): e is ProjectCount =>
          typeof e?.projectId === 'string' &&
          isCount(e?.malicious) &&
          isCount(e?.vulnerable)
      )
    : [];

/** The response of GET /api/teams/[teamId]/findings, or undefined when it does not have that shape. */
export function readFindingsPage(b: any): FindingsPage | undefined {
  return Array.isArray(b?.findings) &&
    typeof b?.truncated === 'boolean' &&
    (b?.nextCursor === null || typeof b?.nextCursor === 'string') &&
    isCount(b?.limit) &&
    isCount(b?.counts?.malicious) &&
    isCount(b?.counts?.vulnerable)
    ? {
        findings: b.findings,
        truncated: b.truncated,
        nextCursor: b.nextCursor,
        limit: b.limit,
        counts: {
          malicious: b.counts.malicious,
          vulnerable: b.counts.vulnerable,
        },
        ...(Array.isArray(b.byProject)
          ? { byProject: readByProject(b.byProject) }
          : {}),
        ...(b.noticesOff === true ? { noticesOff: true } : {}),
      }
    : undefined;
}

const team = (teamId: string) => `/api/teams/${enc(teamId)}`;

export const inboxApi: InboxApi = {
  listTeams: vendorsApi.listTeams,
  listIncidents: vendorsApi.listIncidents,
  acknowledge: vendorsApi.acknowledge,
  listFindings: (teamId, signal, cursor) =>
    call(
      `${team(teamId)}/findings${cursor ? `?cursor=${enc(cursor)}` : ''}`,
      { signal },
      readFindingsPage
    ),
  listOpenIncidents: (teamId, signal) =>
    call(`${team(teamId)}/vendor-incidents?state=open`, { signal }, b =>
      Array.isArray(b?.incidents) && typeof b?.truncated === 'boolean'
        ? {
            incidents: b.incidents,
            truncated: b.truncated,
            ...(b.watchOff === true ? { watchOff: true } : {}),
            ...(b.noVendors === true ? { noVendors: true } : {}),
          }
        : undefined
    ),
  acknowledgeFinding: async (teamId, findingId) => {
    const result = await call(
      `${team(teamId)}/findings/${enc(findingId)}/acknowledge`,
      { method: 'PATCH' },
      b => (b?.acknowledged === true ? null : undefined)
    );
    if (result.ok) return 'ok';
    if (result.status === 409) return 'still-installed';
    return FINDING_FAILURE[failureKind(result.status)];
  },
  listWorkflowFindings: (teamId, signal) =>
    call(`${team(teamId)}/workflow-findings`, { signal }, readWorkflowFindings),
  countProjects: (teamId, signal) =>
    call('/api/supply-chain/projects', { signal }, b =>
      Array.isArray(b?.projects)
        ? b.projects.filter((p: { teamId?: unknown }) => p?.teamId === teamId)
            .length
        : undefined
    ),
  listProjects: (teamId, signal) =>
    call('/api/supply-chain/projects', { signal }, b =>
      Array.isArray(b?.projects)
        ? b.projects
            .filter(
              (p: { teamId?: unknown; id?: unknown; name?: unknown }) =>
                p?.teamId === teamId &&
                typeof p.id === 'string' &&
                typeof p.name === 'string'
            )
            .map(
              (p: {
                id: string;
                name: string;
                coverage?: unknown;
                dependencyCount?: unknown;
                workflowExisting?: unknown;
              }) => {
                const coverage = readCoverage(p.coverage);
                return {
                  id: p.id,
                  name: p.name,
                  ...(coverage ? { coverage } : {}),
                  ...(p.dependencyCount === null ||
                  typeof p.dependencyCount === 'number'
                    ? { dependencyCount: p.dependencyCount }
                    : {}),
                  ...(p.workflowExisting === null ||
                  typeof p.workflowExisting === 'number'
                    ? { workflowExisting: p.workflowExisting }
                    : {}),
                };
              }
            )
        : undefined
    ),
  countVendors: async (teamId, signal): Promise<ApiResult<number>> => {
    const result = await vendorsApi.listInventory(teamId, signal);
    return result.ok
      ? {
          ok: true as const,
          status: result.status,
          data: result.data.vendors.length,
        }
      : failure(result);
  },
};
