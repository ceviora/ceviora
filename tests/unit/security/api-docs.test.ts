/**
 * /api/docs loaded Swagger UI from unpkg without Subresource Integrity, with no CSP, publicly cached, in production.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { NextRequest } from 'next/server';

const req = () => new NextRequest('http://localhost:33000/api/docs');

describe('/api/docs', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    delete process.env['API_DOCS_ENABLED'];
  });

  it('is not served in production unless API_DOCS_ENABLED=true', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const { GET } = await import('@/app/api/docs/route');
    const { GET: getJson } = await import('@/app/api/docs/openapi.json/route');
    expect((await GET(req())).status).toBe(404);
    expect((await getJson(req())).status).toBe(404);
  });

  it('pins every external asset with integrity and sends a nonce-based CSP, uncached', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    const { GET } = await import('@/app/api/docs/route');
    const res = await GET(req());
    const html = await res.text();
    const csp = res.headers.get('content-security-policy') ?? '';

    const external = [...html.matchAll(/<(script|link)\b[^>]*(?:src|href)="https:[^"]+"[^>]*>/g)].map((m) => m[0]);
    expect(external.length).toBe(3);
    for (const tag of external) expect(tag).toMatch(/integrity="sha384-[A-Za-z0-9+/=]+"/);

    const nonce = /nonce-([^']+)'/.exec(csp)?.[1];
    expect(nonce).toBeTruthy();
    expect(html).toContain(`<script nonce="${nonce}">`);
    expect(csp).toContain("default-src 'none'");
    expect(csp).not.toContain("'unsafe-eval'");
    expect(res.headers.get('cache-control')).toBe('no-store');
  });
});
