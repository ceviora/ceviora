/**
 * ADR-0031: the links in e-mail are built from the validated origin only. With none, the mail has no URL of ours (the
 * place is named in words) and is still produced; the misconfiguration is logged once per process.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const error = vi.fn();
vi.mock('@/app/lib/monitoring/logger', () => ({
  logger: {
    error: (...a: unknown[]) => error(...a),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  },
}));

import { describeFindings } from '@/app/lib/supply-chain/finding-delivery';
import { describeSuspicious } from '@/app/lib/supply-chain/suspicious';
import { describeVendorIncident } from '@/app/lib/vendors/notify';
import { resetMailLinkReport } from '@/app/lib/notifications/mail-link';

const row = {
  id: '1',
  advisoryId: 'MAL-2026-1',
  name: 'left-pad',
  version: '1.3.1',
  isMalicious: true,
  openedAt: new Date('2026-11-22T00:00:00Z'),
  summary: 'Malicious code',
};
const event = {
  auditId: 'a',
  projectId: 'p1',
  ref: 'refs/heads/main',
  kind: 'new-ref' as const,
  scope: 'default' as const,
  previousCount: null,
  basis: null,
  missingCount: null,
  anchorAt: null,
  currentCount: 3,
  tokenId: 't1',
  tokenName: 'ci',
  tokenPrefix: 'abcd',
  notify: true as const,
  retryTargets: null,
  suppressedCount: 0,
  suppressedRefs: [],
};
const vendor = () =>
  describeVendorIncident({
    vendorName: 'Acme',
    title: 'Acme key leak',
    sourceUrl: 'https://blog.example.com/a',
    confidence: 'confirmed',
    incidentId: 'i1',
    teamId: 't1',
    domains: ['blog.example.com'],
    steps: [],
  });
const all = () => {
  const f = describeFindings('malicious', 'web', [row], 'p1');
  const s = describeSuspicious(event as never, 'web');
  const v = vendor();
  return { f, s, v, texts: [f.text, s.text, v.text, v.html] };
};

const saved = {
  a: process.env['NEXT_PUBLIC_APP_URL'],
  b: process.env['APP_URL'],
};
const use = (value: string | undefined) => {
  delete process.env['APP_URL'];
  if (value === undefined) delete process.env['NEXT_PUBLIC_APP_URL'];
  else process.env['NEXT_PUBLIC_APP_URL'] = value;
};
beforeEach(() => {
  error.mockClear();
  resetMailLinkReport();
});
afterEach(() => {
  for (const [k, v] of [
    ['NEXT_PUBLIC_APP_URL', saved.a],
    ['APP_URL', saved.b],
  ] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe('no valid origin', () => {
  it.each([
    undefined,
    'javascript:alert(1)',
    'app.example.com',
    'localhost:33000',
    'https://u:p@app.example.com',
  ])(
    'origin %j: no URL of ours and no line that starts with /dashboard in any mail',
    value => {
      use(value);
      const { f, s, v, texts } = all();
      for (const text of texts) {
        expect(text).not.toMatch(/undefined|javascript:|app\.example\.com/);
        expect(text).not.toMatch(/(^|[\s(])\/dashboard/m);
        expect(text).not.toMatch(/https?:\/\/[^\s]*\/dashboard/);
      }
      expect(f.text).toContain(
        'Details: open Ceviora, then Projects → the project'
      );
      expect(v.text).toContain(
        'View in Ceviora: open Ceviora, then Vendors → the incident'
      );
      expect(s.text).toContain(
        'How to revoke: open Ceviora, then Projects → the project → Tokens'
      );
      // the API path stands without an origin, marked as a path
      expect(s.text).toContain(
        'DELETE /api/supply-chain/projects/p1/tokens/t1 (API path)'
      );
      expect(s.url).toBeNull();
      // the in-app path is unchanged
      expect(f.path).toBe('/dashboard/projects/p1');
      expect(s.path).toBe('/dashboard/projects/p1');
    }
  );

  it('the mail is still produced, and the error is logged once per process, not per mail', () => {
    use(undefined);
    all();
    all();
    expect(error).toHaveBeenCalledTimes(1);
  });
});

describe('a valid origin', () => {
  it('puts absolute URLs in', () => {
    use('https://app.example.com');
    const { f, s, v } = all();
    expect(f.text).toContain(
      'Details: https://app.example.com/dashboard/projects/p1'
    );
    expect(v.text).toContain(
      'View in Ceviora: https://app.example.com/dashboard/vendors?team=t1&incident=i1'
    );
    expect(s.text).toContain(
      'How to revoke: open https://app.example.com/dashboard/projects/p1,'
    );
    expect(s.text).toContain(
      'DELETE https://app.example.com/api/supply-chain/projects/p1/tokens/t1'
    );
    expect(s.text).not.toContain('(API path)');
    expect(s.url).toBe('https://app.example.com/dashboard/projects/p1');
    expect(error).not.toHaveBeenCalled();
  });
});
