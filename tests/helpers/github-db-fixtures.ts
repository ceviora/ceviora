/**
 * Rows of the GitHub App tables for db tests (ADR-0026 / 0028), so a new required column is added in one place.
 * Only the data is built here; each test creates the rows with its own client and cleans up its own teams.
 */
export const githubInstallationData = (
  teamId: string,
  githubInstallationId: bigint,
  extra: Record<string, unknown> = {}
) => ({
  githubInstallationId,
  teamId,
  githubAccountId: 9_000_000_500n,
  accountLogin: 'octo-org',
  accountType: 'Organization',
  repositorySelection: 'selected',
  permissions: { contents: 'read', metadata: 'read' },
  ...extra,
});

export const githubRepositoryData = (
  installationId: string,
  githubRepositoryId: bigint,
  extra: Record<string, unknown> = {}
) => ({
  installationId,
  githubRepositoryId,
  fullName: 'octo-org/app',
  private: true,
  defaultBranch: 'main',
  ...extra,
});
