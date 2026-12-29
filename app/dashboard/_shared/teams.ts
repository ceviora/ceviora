import { call, type ApiResult } from './http';
import type { TeamRole } from './team';

export interface ActiveTeam {
  id: string;
  name: string;
  role: TeamRole;
}

/**
 * The teams the user is an active member of (`/api/teams` lists an inactive team too; it is left out here, as the
 * server's team routes refuse it), each with the user's role. The one reading of that answer for the screens that
 * show one team at a time.
 */
export const listActiveTeams = (
  signal?: AbortSignal
): Promise<ApiResult<ActiveTeam[]>> =>
  call('/api/teams', { signal }, b =>
    Array.isArray(b?.teams)
      ? b.teams
          .filter((t: { isActive?: unknown }) => t?.isActive === true)
          .map((t: { id: string; name: string; userRole: TeamRole }) => ({
            id: t.id,
            name: t.name,
            role: t.userRole,
          }))
      : undefined
  );
