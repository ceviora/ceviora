import { JSON_HEADERS, call, enc, type ApiResult } from '../_shared/http';
import type { TeamRole } from '../_shared/team';
import { listActiveTeams } from '../_shared/teams';
import { readCandidates, type VendorCandidatesData } from './candidates-model';
import type { IncidentItem, TeamVendorItem, VendorItem } from './model';

/**
 * Calls to /api/vendors and /api/teams/[teamId]/vendor*. Same session rule as the Projects screen: the same-origin
 * cookie, nothing attached by hand.
 */
export interface VendorsApi {
  /** The teams the user is an active member of (an inactive team is left out, as the server does) */
  listTeams(
    signal?: AbortSignal
  ): Promise<ApiResult<{ id: string; name: string }[]>>;
  listCatalog(signal?: AbortSignal): Promise<ApiResult<VendorItem[]>>;
  listInventory(
    teamId: string,
    signal?: AbortSignal
  ): Promise<ApiResult<{ role: TeamRole; vendors: TeamVendorItem[] }>>;
  addVendor(teamId: string, vendorId: string): Promise<ApiResult<null>>;
  /** Several at once, all or none: how many were added. Absent: the screen offers one at a time. */
  addVendors?(teamId: string, vendorIds: string[]): Promise<ApiResult<number>>;
  removeVendor(teamId: string, vendorId: string): Promise<ApiResult<null>>;
  /** The team's incidents, and whether the server cut the list at its limit (the oldest are the ones left out). */
  listIncidents(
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
  acknowledge(teamId: string, noticeId: string): Promise<ApiResult<null>>;
  /** The vendors the team's repositories suggest (ADR-0028 section 5). Adding a candidate is `addVendor`. */
  listCandidates(
    teamId: string,
    signal?: AbortSignal
  ): Promise<ApiResult<VendorCandidatesData>>;
  /** `seenEvidenceAt` is the `evidenceChangedAt` the screen showed. */
  dismissCandidate(
    teamId: string,
    vendorId: string,
    seenEvidenceAt: string
  ): Promise<ApiResult<null>>;
}

const team = (teamId: string) => `/api/teams/${enc(teamId)}`;

export const vendorsApi: VendorsApi = {
  listTeams: signal => listActiveTeams(signal),
  listCatalog: signal =>
    call('/api/vendors', { signal }, b =>
      Array.isArray(b?.vendors) ? b.vendors : undefined
    ),
  listInventory: (teamId, signal) =>
    call(`${team(teamId)}/vendors`, { signal }, b =>
      b?.role && Array.isArray(b?.vendors)
        ? { role: b.role, vendors: b.vendors }
        : undefined
    ),
  addVendor: (teamId, vendorId) =>
    call(
      `${team(teamId)}/vendors`,
      {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ vendorId }),
      },
      b => (b?.added === true ? null : undefined)
    ),
  addVendors: (teamId, vendorIds) =>
    call(
      `${team(teamId)}/vendors`,
      {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ vendorIds }),
      },
      b =>
        b?.added === true && typeof b.count === 'number' ? b.count : undefined
    ),
  removeVendor: (teamId, vendorId) =>
    call(`${team(teamId)}/vendors/${enc(vendorId)}`, { method: 'DELETE' }, b =>
      b?.removed === true ? null : undefined
    ),
  listIncidents: (teamId, signal) =>
    call(`${team(teamId)}/vendor-incidents`, { signal }, b =>
      Array.isArray(b?.incidents)
        ? {
            incidents: b.incidents,
            truncated: b.truncated === true,
            ...(b.watchOff === true ? { watchOff: true } : {}),
            ...(b.noVendors === true ? { noVendors: true } : {}),
          }
        : undefined
    ),
  listCandidates: (teamId, signal) =>
    call(`${team(teamId)}/vendor-candidates`, { signal }, readCandidates),
  dismissCandidate: (teamId, vendorId, seenEvidenceAt) =>
    call(
      `${team(teamId)}/vendor-candidates`,
      {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ vendorId, seenEvidenceAt }),
      },
      b => (b?.dismissed === true ? null : undefined)
    ),
  acknowledge: (teamId, noticeId) =>
    call(
      `${team(teamId)}/vendor-incidents/${enc(noticeId)}/acknowledge`,
      { method: 'PATCH' },
      b => (b?.acknowledged === true ? null : undefined)
    ),
};
