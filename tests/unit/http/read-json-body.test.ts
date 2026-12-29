// @vitest-environment node
/**
 * readJsonBody (and readTeamJsonBody, which passes the team limit): a body that did not arrive in time is 408, one
 * larger than the limit is 413, one that is not JSON is 400, and a JSON body comes back parsed. The deadline is reached
 * by mocking readLimitedBody, so the test does not wait 30 seconds.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const limited = vi.hoisted(() => ({
  TIMED_OUT: Symbol('timed out'),
  readLimitedBody: vi.fn(),
}));
vi.mock('@/app/lib/http/read-limited-body', () => limited);

import { readJsonBody } from '@/app/lib/http/read-json-body';
import {
  readTeamJsonBody,
  TEAM_BODY_MAX_BYTES,
} from '@/app/lib/teams/read-team-body';

const request = () =>
  new Request('http://localhost:33000/x', { method: 'POST', body: '{}' });

beforeEach(() => {
  limited.readLimitedBody.mockReset();
});

describe('readJsonBody', () => {
  it('a body that did not arrive in time is 408', async () => {
    limited.readLimitedBody.mockResolvedValue(limited.TIMED_OUT);
    const res = await readJsonBody(request(), 10);
    expect(res).toBeInstanceOf(Response);
    expect((res as Response).status).toBe(408);
    expect(await (res as Response).json()).toEqual({
      error: 'Request timeout',
    });
  });

  it('a body over the limit is 413', async () => {
    limited.readLimitedBody.mockResolvedValue(null);
    const res = (await readJsonBody(request(), 10)) as Response;
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: 'Request body too large' });
  });

  it('a body that is not JSON is 400', async () => {
    limited.readLimitedBody.mockResolvedValue('{not json');
    const res = (await readJsonBody(request(), 10)) as Response;
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON' });
  });

  it('a JSON body comes back parsed, read with the given limit', async () => {
    limited.readLimitedBody.mockResolvedValue('{"name":"チーム"}');
    const req = request();
    expect(await readJsonBody(req, 123)).toEqual({ value: { name: 'チーム' } });
    expect(limited.readLimitedBody).toHaveBeenCalledWith(req, 123);
  });
});

describe('readTeamJsonBody', () => {
  it('reads with the team limit and answers 408 like readJsonBody', async () => {
    limited.readLimitedBody.mockResolvedValue(limited.TIMED_OUT);
    const req = request();
    const res = (await readTeamJsonBody(req)) as Response;
    expect(res.status).toBe(408);
    expect(limited.readLimitedBody).toHaveBeenCalledWith(
      req,
      TEAM_BODY_MAX_BYTES
    );
  });
});
