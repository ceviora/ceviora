/** Wire-shaped rows of GET /api/github/installations for the GitHub connection screen's tests. */
import type {
  ConnectionItem,
  RepositoryItem,
} from '@/app/dashboard/settings/github/model';

export const repo = (over: Partial<RepositoryItem> = {}): RepositoryItem => ({
  id: 'r-1',
  githubRepositoryId: '1',
  fullName: 'acme/web',
  private: true,
  defaultBranch: 'main',
  enabled: true,
  syncStatus: 'ok',
  lastSyncedAt: '2026-11-15T03:04:00.000Z',
  projectId: 'p-1',
  syncPending: false,
  projectDeleted: false,
  ...over,
});

export const connection = (
  over: Partial<ConnectionItem> = {}
): ConnectionItem => ({
  id: 'c-1',
  githubInstallationId: '4242',
  teamId: 't-1',
  accountLogin: 'acme',
  accountType: 'Organization',
  repositorySelection: 'selected',
  state: 'active',
  repositoriesSyncPending: false,
  repositoriesSyncRequestedAt: null,
  role: 'OWNER',
  repositories: [repo()],
  ...over,
});

export const ok = <T>(data: T) => ({ ok: true as const, status: 200, data });
