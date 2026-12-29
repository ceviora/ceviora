/**
 * csp-hardening: the production CSP must not allow eval or third-party script hosts (unpkg serves any npm
 * package), and API responses get basic security headers now that /api goes through the proxy.
 */
import { describe, it, expect, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.mock('@/app/api/_lib/auth', () => ({ verifyAccessToken: vi.fn(() => null) }));

const { proxy } = await import('@/proxy');
const call = (path: string) => proxy(new NextRequest(`http://localhost:33000${path}`, { headers: { host: 'localhost:33000' } }));

describe('production CSP', () => {
  it('has no unsafe-eval and no third-party script or style hosts', async () => {
    const res = await call('/login');
    const csp = res.headers.get('content-security-policy') ?? '';
    const scriptSrc = csp.split(';').map((d) => d.trim()).find((d) => d.startsWith('script-src')) ?? '';
    const styleSrc = csp.split(';').map((d) => d.trim()).find((d) => d.startsWith('style-src')) ?? '';
    expect(scriptSrc).toMatch(/^script-src 'self'/);
    expect(scriptSrc).toMatch(/'nonce-/);
    expect(scriptSrc).not.toContain("'unsafe-eval'");
    expect(scriptSrc).not.toMatch(/https?:/);
    expect(styleSrc).not.toMatch(/https?:/);
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
  });
});

describe('API responses', () => {
  it.each(['/api/health', '/api/alerts'])('%s gets nosniff, referrer policy and frame denial', async (path) => {
    const res = await call(path);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
  });
});
