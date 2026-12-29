import { sessionFetch } from '@/app/lib/http/session-fetch';
import { JSON_HEADERS, enc, isObject } from '../../_shared/http';
import { listActiveTeams, type ActiveTeam } from '../../_shared/teams';
import { readTeamDetail, type TeamDetail, type TeamRole } from './model';

/** Like the other screens' ApiResult, plus the `error` text of the API (the screen translates the known ones). */
export type TeamResult<T> =
  | { ok: true; status: number; data: T }
  | { ok: false; status: number; message?: string };

async function send<T>(
  url: string,
  init: RequestInit,
  pick: (body: unknown) => T | undefined
): Promise<TeamResult<T>> {
  let response: Response;
  try {
    response = await sessionFetch(url, {
      credentials: 'same-origin',
      cache: 'no-store',
      ...init,
    });
  } catch {
    return { ok: false, status: 0 };
  }
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    /* an empty or non-JSON body */
  }
  if (!response.ok) {
    const message =
      isObject(body) && typeof body.error === 'string' ? body.error : undefined;
    return {
      ok: false,
      status: response.status,
      ...(message === undefined ? {} : { message }),
    };
  }
  let data: T | undefined;
  try {
    data = pick(body);
  } catch {
    data = undefined;
  }
  return data === undefined
    ? { ok: false, status: response.status }
    : { ok: true, status: response.status, data };
}

const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: JSON_HEADERS,
  body: JSON.stringify(body),
});
const done = () => null;

/** Calls to /api/teams/**. The same-origin cookie is the session; nothing is attached by hand. */
export interface TeamApi {
  listTeams(signal?: AbortSignal): Promise<TeamResult<ActiveTeam[]>>;
  getTeam(
    teamId: string,
    signal?: AbortSignal
  ): Promise<TeamResult<TeamDetail>>;
  /** OWNER / ADMIN */
  rename(teamId: string, name: string): Promise<TeamResult<null>>;
  /** OWNER / ADMIN (OWNER to invite an owner). Sends an invitation; the person joins by accepting it. */
  invite(
    teamId: string,
    email: string,
    role: TeamRole
  ): Promise<TeamResult<null>>;
  /** OWNER / ADMIN (an invitation to the owner role: OWNER only). 409 when it is no longer pending. */
  cancelInvitation(
    teamId: string,
    invitationId: string
  ): Promise<TeamResult<null>>;
  /** Same people as cancelling. A new link is mailed and the earlier one stops working. */
  resendInvitation(
    teamId: string,
    invitationId: string
  ): Promise<TeamResult<null>>;
  /** OWNER / ADMIN (OWNER when an owner role is involved). 400 for the last owner. */
  changeRole(
    teamId: string,
    memberId: string,
    role: TeamRole
  ): Promise<TeamResult<null>>;
  /** OWNER / ADMIN, or the member themselves. 400 for the last owner. */
  removeMember(teamId: string, memberId: string): Promise<TeamResult<null>>;
  /** Global ADMIN / SUPER_ADMIN (the RBAC permission team:create); the caller becomes the OWNER */
  createTeam(
    name: string,
    slug: string
  ): Promise<TeamResult<{ id: string; name: string }>>;
  /** OWNER (soft delete) */
  deleteTeam(teamId: string): Promise<TeamResult<null>>;
}

export const teamApi: TeamApi = {
  listTeams: signal => listActiveTeams(signal),
  getTeam: (teamId, signal) =>
    send(`/api/teams/${enc(teamId)}`, { signal }, readTeamDetail),
  rename: (teamId, name) =>
    send(`/api/teams/${enc(teamId)}`, json('PATCH', { name }), done),
  invite: (teamId, email, role) =>
    send(
      `/api/teams/${enc(teamId)}/members`,
      json('POST', { email, role }),
      done
    ),
  cancelInvitation: (teamId, invitationId) =>
    send(
      `/api/teams/${enc(teamId)}/invitations/${enc(invitationId)}`,
      { method: 'DELETE' },
      done
    ),
  resendInvitation: (teamId, invitationId) =>
    send(
      `/api/teams/${enc(teamId)}/invitations/${enc(invitationId)}/resend`,
      { method: 'POST' },
      done
    ),
  changeRole: (teamId, memberId, role) =>
    send(
      `/api/teams/${enc(teamId)}/members/${enc(memberId)}`,
      json('PATCH', { role }),
      done
    ),
  removeMember: (teamId, memberId) =>
    send(
      `/api/teams/${enc(teamId)}/members/${enc(memberId)}`,
      { method: 'DELETE' },
      done
    ),
  createTeam: (name, slug) =>
    send('/api/teams', json('POST', { name, slug }), b =>
      isObject(b) && typeof b.id === 'string'
        ? { id: b.id, name: typeof b.name === 'string' ? b.name : name }
        : undefined
    ),
  deleteTeam: teamId =>
    send(`/api/teams/${enc(teamId)}`, { method: 'DELETE' }, done),
};
