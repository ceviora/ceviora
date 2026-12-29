'use client';

import { useState } from 'react';
import type { ApiResult } from '../_shared/http';
import { failure, useTeamSelection } from '../useTeamSelection';
import { vendorsApi, type VendorsApi } from './api';
import VendorsView from './VendorsView';
import type { ActionOutcome } from '../_shared/action-outcome';
import type { TeamRole } from '../_shared/team';
import type { CandidatesState } from './candidates-model';
import type { IncidentItem, TeamVendorItem, VendorItem } from './model';

export interface VendorsContentProps {
  /** `?team=`: selected first when the user is an active member of it (anything else is ignored) */
  preferredTeamId?: string | null;
  /** `?incident=`: scrolled to and focused when the selected team's list has it (anything else is ignored) */
  focusIncidentId?: string | null;
  api?: VendorsApi;
  /** The global role is SUPER_ADMIN (null: not known yet) */
  isSuperAdmin?: boolean | null;
}

interface TeamVendors {
  catalog: VendorItem[];
  role: TeamRole;
  inventory: TeamVendorItem[];
  incidents: IncidentItem[];
  /** The server cut the incident list at its limit */
  incidentsTruncated: boolean;
  /** Breaches are not looked for at some or all of the vendors */
  watchOff: boolean;
  /** A failed read does not hide the rest of the screen */
  candidates: CandidatesState;
}

/** The incident list and whether the server cut it; empty while nothing is loaded. */
function incidentProps(data: TeamVendors | null) {
  return {
    incidents: data ? data.incidents : [],
    incidentsTruncated: data ? data.incidentsTruncated : false,
    watchOff: data ? data.watchOff : false,
  };
}

/** Loads the user's teams (useTeamSelection), then the catalog, the inventory and the incidents of the selected team. */
export default function VendorsContent({
  preferredTeamId = null,
  focusIncidentId = null,
  api = vendorsApi,
  isSuperAdmin = null,
}: VendorsContentProps) {
  const selection = useTeamSelection<TeamVendors>({
    preferredTeamId,
    listTeams: signal => api.listTeams(signal),
    load: async (teamId, signal): Promise<ApiResult<TeamVendors>> => {
      const [cat, inv, inc, cand] = await Promise.all([
        api.listCatalog(signal),
        api.listInventory(teamId, signal),
        api.listIncidents(teamId, signal),
        api.listCandidates(teamId, signal),
      ]);
      if (!inv.ok) return failure(inv);
      if (!inc.ok) return failure(inc);
      if (!cat.ok) return failure(cat);
      return {
        ok: true,
        status: 200,
        data: {
          catalog: cat.data,
          role: inv.data.role,
          inventory: inv.data.vendors,
          incidents: inc.data.incidents,
          incidentsTruncated: inc.data.truncated,
          watchOff: inc.data.watchOff === true,
          candidates: cand.ok
            ? { kind: 'ready', data: cand.data }
            : { kind: 'failed' },
        },
      };
    },
  });
  // The link target applies to the team it came with, and only until the user picks another team
  const [picked, setPicked] = useState(false);
  const focusId =
    !picked && selection.teamId === preferredTeamId ? focusIncidentId : null;
  const { teamId, reload } = selection;

  async function act(
    call: (id: string) => Promise<{ ok: boolean; status: number }>,
    id: string
  ): Promise<ActionOutcome> {
    if (!teamId) return false;
    const result = await call(id);
    if (result.ok) reload();
    return { ok: result.ok, status: result.status };
  }

  return (
    <VendorsView
      state={selection.state}
      teams={selection.teams}
      teamId={teamId}
      onTeamChange={id => {
        setPicked(true);
        selection.select(id);
      }}
      role={selection.data?.role ?? null}
      inventory={selection.data?.inventory ?? []}
      catalog={selection.data?.catalog ?? []}
      {...incidentProps(selection.data)}
      focusIncidentId={focusId}
      isSuperAdmin={isSuperAdmin}
      onRetry={selection.retry}
      onAdd={id => act(v => api.addVendor(teamId!, v), id)}
      {...(api.addVendors
        ? {
            onAddMany: async (vendorIds: string[]) => {
              const result = await api.addVendors!(teamId!, vendorIds);
              if (result.ok) reload();
              return result.ok
                ? { ok: true, status: result.status, count: result.data }
                : { ok: false, status: result.status };
            },
          }
        : {})}
      onRemove={id => act(v => api.removeVendor(teamId!, v), id)}
      onAcknowledge={id => act(n => api.acknowledge(teamId!, n), id)}
      candidates={selection.data?.candidates ?? { kind: 'failed' }}
      onDismissCandidate={async (vendorId, seenEvidenceAt) => {
        if (!teamId) return false;
        const result = await api.dismissCandidate(
          teamId,
          vendorId,
          seenEvidenceAt
        );
        if (result.ok) reload();
        return { ok: result.ok, status: result.status };
      }}
    />
  );
}
