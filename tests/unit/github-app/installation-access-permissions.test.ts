import { describe, expect, it, vi } from 'vitest';
import { GithubClient } from '@/app/lib/github-app/client';

/** The worker's installation token never carries Members: that permission belongs to the user token's check only. */
describe('createInstallationToken permissions', () => {
  it('never asks for members (contents: false)', async () => {
    const fetchImpl = vi.fn(
      async (_url: URL, _init: { body: string }) =>
        new Response(
          JSON.stringify({
            token: 'ghs_x',
            expires_at: '2026-12-04T01:00:00Z',
          }),
          { status: 201, headers: { 'content-type': 'application/json' } }
        )
    );
    const client = new GithubClient({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      timeoutMs: 500,
    });
    await client.createInstallationToken('jwt', 4242n, {
      repositoryIds: [77n],
      contents: false,
    });
    const permissions = JSON.parse(fetchImpl.mock.calls[0]![1].body)
      .permissions as Record<string, string>;
    expect(permissions).not.toHaveProperty('members');
    expect(Object.keys(permissions)).toEqual(['metadata']);
  });
});
