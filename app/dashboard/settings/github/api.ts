import { JSON_HEADERS, call, enc, type ApiResult } from '../../_shared/http';
import { listActiveTeams, type ActiveTeam } from '../../_shared/teams';
import { refreshSessionNow } from '@/app/lib/http/session-fetch';
import type { InstallFlow } from '@/app/lib/github/install';
import {
  isGithubInstallUrl,
  readConnections,
  type ConnectionItem,
} from './model';

/** Calls to /api/teams, /api/github/*. The same-origin cookie is the session; nothing is attached by hand. */
export interface GithubApi {
  /** The teams the user is an active member of, with the user's role in each */
  listTeams(signal?: AbortSignal): Promise<ApiResult<ActiveTeam[]>>;
  listConnections(
    teamId: string,
    signal?: AbortSignal
  ): Promise<ApiResult<ConnectionItem[]>>;
  /**
   * Resolves with the GitHub URL to send the browser to (code NOT_CONFIGURED when the App is not set up here).
   * `authorize`: the account already has the App (GitHub's user authorization alone).
   * On success the session is rotated before this resolves (ADR-0027 section 4); a session found over resolves with
   * status 401 while the tab goes to the login page.
   */
  startInstall(
    teamId: string,
    flow?: InstallFlow
  ): Promise<ApiResult<{ url: string }>>;
  setEnabled(repositoryId: string, enabled: boolean): Promise<ApiResult<null>>;
  /**
   * Turns the workflow check of an installation on or off (OWNER / ADMIN; ADR-0028). Off deletes the findings and
   * hints of its repositories. Codes: WORKFLOW_SCAN_STOPPED (the flag is off), INSTALLATION_REMOVED.
   */
  setWorkflowScan(
    installationId: string,
    enabled: boolean
  ): Promise<ApiResult<null>>;
  /**
   * Asks the worker to list the installation's repositories again (OWNER / ADMIN; for a webhook that did not arrive).
   * `requested: false`: a list was already waiting, or the last request is too recent. Codes: INSTALLATION_REMOVED,
   * SYNC_STOPPED (the repository sync is off in this environment: nothing was requested).
   * Status 403 for a member who may not.
   */
  requestRepositoryList(
    installationId: string
  ): Promise<ApiResult<{ requested: boolean }>>;
}

export const githubApi: GithubApi = {
  listTeams: signal => listActiveTeams(signal),
  listConnections: (teamId, signal) =>
    call(
      `/api/github/installations?teamId=${enc(teamId)}`,
      { signal },
      readConnections
    ),
  startInstall: async (teamId, flow = 'install') => {
    const result = await call(
      '/api/github/install/start',
      {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ teamId, flow }),
      },
      b => (isGithubInstallUrl(b?.url) ? { url: b.url } : undefined)
    );
    if (!result.ok) return result;
    // The browser leaves for GitHub next and comes back with a plain navigation: start that trip with a fresh access
    // token (ADR-0027), or a short remainder runs out on GitHub's pages and the return gets a 401. A session that is
    // over goes to the login page instead (the return could only meet a 401); a rotation not known to fail does not
    // stop the start
    if ((await refreshSessionNow()) === 'expired')
      return { ok: false, status: 401 };
    return result;
  },
  setEnabled: (repositoryId, enabled) =>
    call(
      `/api/github/repositories/${enc(repositoryId)}`,
      {
        method: 'PATCH',
        headers: JSON_HEADERS,
        body: JSON.stringify({ enabled }),
      },
      b => (b?.repository ? null : undefined)
    ),
  setWorkflowScan: (installationId, enabled) =>
    call(
      `/api/github/installations/${enc(installationId)}`,
      {
        method: 'PATCH',
        headers: JSON_HEADERS,
        body: JSON.stringify({ workflowScan: enabled }),
      },
      b => (b?.installation ? null : undefined)
    ),
  requestRepositoryList: installationId =>
    call(
      `/api/github/installations/${enc(installationId)}/sync`,
      { method: 'POST' },
      b =>
        b?.installation && typeof b?.requested === 'boolean'
          ? { requested: b.requested }
          : undefined
    ),
};
