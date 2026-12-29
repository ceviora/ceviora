/** Anyone can post a CSP report, so its body is read up to a limit instead of being buffered whole. */
import { describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { GET, POST } from '@/app/api/security/csp-report/route';
import { logger } from '@/app/lib/monitoring/logger';

const LIMIT = 64 * 1024;
const report = (blockedURI: string) =>
  JSON.stringify({
    'csp-report': { blockedURI, violatedDirective: 'img-src' },
  });
const EMPTY = report('').length;
const request = (body: BodyInit, type = 'application/csp-report') =>
  new NextRequest('http://localhost/api/security/csp-report', {
    method: 'POST',
    headers: { 'content-type': type },
    body,
    // needed by Node.js for a stream body
    ...({ duplex: 'half' } as object),
  });
const stream = (text: string) => {
  let sent = 0;
  const pulled = { bytes: 0 };
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const part = text.slice(sent, sent + 16 * 1024);
      if (!part) return controller.close();
      sent += part.length;
      pulled.bytes += part.length;
      controller.enqueue(new TextEncoder().encode(part));
    },
  });
  return { body, pulled };
};

describe('POST /api/security/csp-report', () => {
  it('takes a report of exactly the limit, with either content type', async () => {
    const body = report('a'.repeat(LIMIT - EMPTY));
    expect(body.length).toBe(LIMIT);
    for (const type of ['application/csp-report', 'application/json'])
      expect((await POST(request(body, type))).status).toBe(200);
  });

  it('refuses one byte more with a 413 and logs none of it', async () => {
    const spies = (['info', 'warn', 'error'] as const).map(level =>
      vi.spyOn(logger, level)
    );
    const body = report('a'.repeat(LIMIT - EMPTY + 1));
    expect((await POST(request(body))).status).toBe(413);
    for (const spy of spies) {
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    }
  });

  it('stops reading a body without a length soon after the limit', async () => {
    const { body, pulled } = stream(report('a'.repeat(4 * 1024 * 1024)));
    expect((await POST(request(body))).status).toBe(413);
    expect(pulled.bytes).toBeLessThan(LIMIT * 3);
  });

  it('still refuses another content type, and describes itself', async () => {
    expect((await POST(request('{}', 'text/plain'))).status).toBe(400);
    expect((await GET()).status).toBe(200);
  });
});
