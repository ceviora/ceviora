// @vitest-environment node
/** The worker and the web read the repository sync flag with the same rule. */
import { describe, expect, it } from 'vitest';

describe('the sync flag has one reader', () => {
  it.each([
    [{}, false],
    [{ GITHUB_APP_SYNC_ENABLED: '' }, false],
    [{ GITHUB_APP_SYNC_ENABLED: '1' }, false],
    [{ GITHUB_APP_SYNC_ENABLED: 'TRUE' }, false],
    [{ GITHUB_APP_SYNC_ENABLED: 'false' }, false],
    [{ GITHUB_APP_SYNC_ENABLED: 'true' }, true],
  ])('the worker and the web agree on %j', async (env, expected) => {
    const { githubAppSyncEnabled } =
      await import('@/app/workers/github-app-sync-worker');
    const web = await import('@/app/lib/github/config');
    expect(githubAppSyncEnabled(env)).toBe(expected);
    expect(web.githubAppSyncEnabled(env)).toBe(expected);
  });
});
