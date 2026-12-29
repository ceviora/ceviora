/** A body that is not a report is the sender's mistake: it is answered with a 4xx and is not logged as an error. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { POST } from '@/app/api/security/csp-report/route';
import { BODY_DEADLINE_MS } from '@/app/lib/http/read-limited-body';
import { logger } from '@/app/lib/monitoring/logger';

const request = (body: BodyInit) =>
  new NextRequest('http://localhost/api/security/csp-report', {
    method: 'POST',
    headers: { 'content-type': 'application/csp-report' },
    body,
    // needed by Node.js for a stream body
    ...({ duplex: 'half' } as object),
  });

describe('POST /api/security/csp-report with a bad body', () => {
  let error: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    error = vi.spyOn(logger, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    error.mockRestore();
  });

  it.each(['', '{', 'x{', 'null', '[]'])(
    'answers %j with a 400',
    async body => {
      expect((await POST(request(body))).status).toBe(400);
      expect(error).not.toHaveBeenCalled();
    }
  );

  it('answers a body that does not arrive with a 408', async () => {
    vi.useFakeTimers();
    const answer = POST(request(new ReadableStream({ pull() {} })));
    await vi.advanceTimersByTimeAsync(BODY_DEADLINE_MS);
    expect((await answer).status).toBe(408);
    expect(error).not.toHaveBeenCalled();
  });
});
