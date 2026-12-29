import { afterEach, describe, expect, it, vi } from 'vitest';
import { vendorsApi } from '@/app/dashboard/vendors/api';

afterEach(() => vi.unstubAllGlobals());

const respond = (body: unknown, status = 200) =>
  vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status }));

describe('vendorsApi.listTeams', () => {
  it('keeps only active teams (a team that is not active is "no team")', async () => {
    vi.stubGlobal(
      'fetch',
      respond({
        teams: [
          { id: 'a', name: 'Active', isActive: true, userRole: 'OWNER' },
          { id: 'b', name: 'Off', isActive: false },
          { id: 'c', name: 'Unknown' },
        ],
      })
    );
    const result = await vendorsApi.listTeams();
    expect(result).toMatchObject({
      ok: true,
      data: [{ id: 'a', name: 'Active', role: 'OWNER' }],
    });
  });

  it('an unexpected shape or an error status is a failure', async () => {
    vi.stubGlobal('fetch', respond({ nope: 1 }));
    expect((await vendorsApi.listTeams()).ok).toBe(false);
    vi.stubGlobal('fetch', respond({}, 500));
    expect((await vendorsApi.listTeams()).ok).toBe(false);
  });
});

describe('vendorsApi calls', () => {
  it('encodes ids in the path and uses the right methods', async () => {
    const fetchMock = respond({ acknowledged: true });
    vi.stubGlobal('fetch', fetchMock);
    await vendorsApi.acknowledge('t/1', 'n 2');
    expect(fetchMock.mock.calls[0]![0]).toBe(
      '/api/teams/t%2F1/vendor-incidents/n%202/acknowledge'
    );
    expect(fetchMock.mock.calls[0]![1]).toMatchObject({ method: 'PATCH' });
  });
});
