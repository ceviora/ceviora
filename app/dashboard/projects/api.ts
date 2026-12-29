import { call, enc, JSON_HEADERS, type ApiResult } from '../_shared/http';
import type { TeamRole } from '../_shared/team';
import type {
  ProjectListItem,
  ProjectSummary,
  TeamOption,
  TokenItem,
} from './model';

/**
 * Calls to /api/supply-chain/projects/** and /api/teams. The session is the same-origin `access_token` cookie, so
 * nothing is attached by hand: a state-changing request only authenticates when it comes from this origin (the CSRF
 * rule of request-auth.ts), which a fetch from this page always does.
 */
export interface ProjectsApi {
  listProjects(signal?: AbortSignal): Promise<ApiResult<ProjectListItem[]>>;
  listTeams(
    signal?: AbortSignal
  ): Promise<ApiResult<(TeamOption & { role: TeamRole })[]>>;
  createProject(input: {
    teamId: string;
    name: string;
    slug: string;
  }): Promise<ApiResult<ProjectSummary>>;
  getProject(
    id: string,
    signal?: AbortSignal
  ): Promise<ApiResult<{ project: ProjectSummary; role: TeamRole }>>;
  deleteProject(id: string): Promise<ApiResult<null>>;
  listTokens(id: string, signal?: AbortSignal): Promise<ApiResult<TokenItem[]>>;
  issueToken(
    id: string,
    input: { name: string; expiresInDays: number }
  ): Promise<ApiResult<{ token: TokenItem; secret: string }>>;
  revokeToken(id: string, tokenId: string): Promise<ApiResult<null>>;
}

const base = '/api/supply-chain/projects';

export const projectsApi: ProjectsApi = {
  listProjects: signal =>
    call(base, { signal }, b =>
      Array.isArray(b?.projects) ? b.projects : undefined
    ),
  listTeams: signal =>
    call('/api/teams', { signal }, b =>
      Array.isArray(b?.teams)
        ? b.teams.map(
            (t: { id: string; name: string; userRole: TeamRole }) => ({
              id: t.id,
              name: t.name,
              role: t.userRole,
            })
          )
        : undefined
    ),
  createProject: input =>
    call(
      base,
      { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(input) },
      b => b?.project
    ),
  getProject: (id, signal) =>
    call(`${base}/${enc(id)}`, { signal }, b =>
      b?.project && b?.role ? { project: b.project, role: b.role } : undefined
    ),
  deleteProject: id =>
    call(`${base}/${enc(id)}`, { method: 'DELETE' }, b =>
      b?.deleted === true ? null : undefined
    ),
  listTokens: (id, signal) =>
    call(`${base}/${enc(id)}/tokens`, { signal }, b =>
      Array.isArray(b?.tokens) ? b.tokens : undefined
    ),
  issueToken: (id, input) =>
    call(
      `${base}/${enc(id)}/tokens`,
      { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(input) },
      b =>
        b?.token && typeof b?.secret === 'string'
          ? { token: b.token, secret: b.secret }
          : undefined
    ),
  revokeToken: (id, tokenId) =>
    call(
      `${base}/${enc(id)}/tokens/${enc(tokenId)}`,
      { method: 'DELETE' },
      b => (b?.revoked === true ? null : undefined)
    ),
};
