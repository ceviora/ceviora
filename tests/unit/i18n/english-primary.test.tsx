/**
 * English is the primary language (User 2026-11-22): the screens start in English and can be switched to Japanese,
 * the notices sent by the server are in English, there is no page before sign-in.
 */
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_LOCALE, parseLocale } from '@/app/lib/i18n/locale';
import { describeFindings } from '@/app/lib/supply-chain/finding-delivery';
import { describeSuspicious } from '@/app/lib/supply-chain/suspicious';
import { describeVendorIncident } from '@/app/lib/vendors/notify';
import { ErrorBoundary } from '@/app/components/ui/ErrorBoundary';
import { i18nWrapper } from '../../helpers/i18n';

const redirect = vi.fn((to: string) => {
  throw new Error(`NEXT_REDIRECT ${to}`);
});
vi.mock('next/navigation', () => ({
  redirect: (to: string) => redirect(to),
  useRouter: () => ({ refresh: vi.fn() }),
}));

const KANA = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;

describe('the default language', () => {
  it('is English, and an unknown cookie value falls back to English', () => {
    expect(DEFAULT_LOCALE).toBe('en');
    for (const value of [undefined, '', 'EN', 'fr', 'en; Path=/', 42]) {
      expect(parseLocale(value)).toBe('en');
    }
    expect(parseLocale('ja')).toBe('ja');
  });
});

describe('the root', () => {
  it('shows no page of its own: it redirects to the dashboard (the proxy sends a visitor without a session to /login)', async () => {
    const { default: Home } = await import('@/app/page');
    expect(() => Home()).toThrow('NEXT_REDIRECT /dashboard');
    expect(redirect).toHaveBeenCalledWith('/dashboard');
  });
});

describe('the notices built by the server are in English', () => {
  const row = {
    id: '1',
    advisoryId: 'MAL-2026-1',
    name: 'left-pad',
    version: '1.3.1',
    isMalicious: true,
    openedAt: new Date('2026-11-22T00:00:00Z'),
    summary: 'Malicious code in left-pad',
  };

  it('a compromised or vulnerable dependency', () => {
    for (const kind of ['malicious', 'vulnerable'] as const) {
      const rows = Array.from({ length: 12 }, (_, i) => ({
        ...row,
        id: String(i),
        version: `1.3.${i + 1}`,
      }));
      const m = describeFindings(kind, 'web', rows, 'p1');
      for (const text of [m.subject, m.title, m.text, m.inApp])
        expect(text).not.toMatch(KANA);
      expect(m.subject).toBe(
        kind === 'malicious'
          ? '[Ceviora] Compromised dependency in project web'
          : '[Ceviora] Vulnerable dependency in project web'
      );
      expect(m.inApp).toContain('Found 12 ');
      expect(m.inApp).toContain('- left-pad@1.3.1 (MAL-2026-1)');
      expect(m.inApp).toMatch(/and \d+ more$/);
      expect(m.text).toContain('Details: ');
    }
    const one = describeFindings('malicious', 'web', [row], 'p1');
    expect(one.inApp).toMatch(/^Found 1 compromised \(malicious\) version in/);
  });

  it('a vendor incident, confirmed and suspected', () => {
    for (const confidence of ['confirmed', 'suspected'] as const) {
      const m = describeVendorIncident({
        vendorName: 'Acme',
        title: 'Acme key leak',
        sourceUrl: 'https://blog.example.com/a',
        confidence,
        incidentId: '11111111-1111-4111-8111-111111111111',
        teamId: '22222222-2222-4222-8222-222222222222',
        domains: ['blog.example.com'],
        steps: [{ text: 'Rotate the key', url: 'https://example.com/keys' }],
      });
      for (const text of [m.subject, m.text, m.html, m.inAppTitle, m.inAppBody])
        expect(text).not.toMatch(KANA);
      expect(m.text).toContain(
        'credentials you have given Acme (API keys, OAuth connections, tokens)'
      );
      expect(m.text).toContain('How to revoke:\n1. Rotate the key');
      expect(m.text).toContain('Source: https://blog.example.com/a');
      expect(m.subject).toBe(
        confidence === 'confirmed'
          ? '[Ceviora] Acme: security incident reported'
          : '[Ceviora] Acme: possible breach (unconfirmed)'
      );
    }
  });

  it('a suspicious submission, both kinds, with suppressed detections', () => {
    const event = {
      auditId: 'a',
      projectId: 'p1',
      ref: 'refs/heads/main',
      scope: 'ref' as never,
      previousCount: 120,
      currentCount: 3,
      tokenId: 't1',
      tokenName: 'ci',
      tokenPrefix: 'abcd',
      notify: true,
      retryTargets: null,
      suppressedCount: 3,
      suppressedRefs: ['refs/heads/a', 'refs/heads/b'],
    };
    for (const kind of ['components-dropped', 'new-ref'] as const) {
      const m = describeSuspicious({ ...event, kind }, 'web');
      for (const text of [m.subject, m.text, m.inAppText])
        expect(text).not.toMatch(KANA);
      expect(m.subject).toBe('[Ceviora] Suspicious submission to project web');
      expect(m.text).toContain('If you did not expect this, revoke the token.');
      expect(m.text).toContain('How to revoke: open ');
      expect(m.text).toContain(
        '3 more submissions of the same kind arrived (refs: refs/heads/a, refs/heads/b, and more).'
      );
    }
    expect(
      describeSuspicious({ ...event, kind: 'components-dropped' }, 'web').text
    ).toContain('component count fell (120 → 3)');
  });
});

describe('the crash screen of the error boundary', () => {
  function Boom(): never {
    throw new Error('network request failed');
  }

  it('is in English outside a language provider, and in the chosen language inside one', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { unmount } = render(
      <ErrorBoundary showDetails={false}>
        <Boom />
      </ErrorBoundary>
    );
    expect(
      screen.getByText('There is a problem with the network connection')
    ).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'Refresh the page' })
    ).toBeTruthy();
    unmount();

    render(
      <ErrorBoundary showDetails={false}>
        <Boom />
      </ErrorBoundary>,
      { wrapper: i18nWrapper('ja') }
    );
    expect(screen.getByText('ネットワーク接続に問題があります')).toBeTruthy();
    spy.mockRestore();
  });
});

describe('the English notices agree in number, and say who found a suspected breach', () => {
  const row = {
    id: '1',
    advisoryId: 'GHSA-1',
    name: 'pkg',
    version: '1.0.0',
    isMalicious: false,
    openedAt: new Date('2026-11-22T00:00:00Z'),
    summary: null,
  };

  it('one finding is singular, several are plural, in every sentence', () => {
    const two = describeFindings(
      'malicious',
      'web',
      [row, { ...row, id: '2', version: '1.0.1' }],
      'p1'
    );
    expect(two.inApp).toContain('Found 2 compromised (malicious) versions');
    expect(two.inApp).toContain('They may already have been installed.');
    const one = describeFindings('malicious', 'web', [row], 'p1');
    expect(one.inApp).toContain('It may already have been installed.');
    const vulnerable = describeFindings('vulnerable', 'web', [row], 'p1');
    expect(vulnerable.inApp).toMatch(/^Found 1 vulnerable version in/);
  });

  it('a new ref with one component says "1 component"', () => {
    const m = describeSuspicious(
      {
        auditId: 'a',
        projectId: 'p1',
        ref: 'refs/heads/new',
        kind: 'new-ref',
        scope: 'ref' as never,
        previousCount: null,
        currentCount: 1,
        tokenId: 't1',
        tokenName: 'ci',
        tokenPrefix: 'abcd',
        notify: true,
        retryTargets: null,
        suppressedCount: 0,
        suppressedRefs: [],
      },
      'web'
    );
    expect(m.text).toContain('(1 component)');
    expect(m.text).not.toContain('1 components');
  });

  it('a suspected vendor breach names Ceviora and a single news report as the source of the suspicion', () => {
    const m = describeVendorIncident({
      vendorName: 'Acme',
      title: 'Acme key leak',
      sourceUrl: 'https://blog.example.com/a',
      confidence: 'suspected',
      incidentId: '11111111-1111-4111-8111-111111111111',
      teamId: '22222222-2222-4222-8222-222222222222',
      domains: ['blog.example.com'],
      steps: [],
    });
    expect(m.text.split('\n')[0]).toBe(
      'Ceviora found a news report suggesting that Acme may have been breached (unconfirmed).'
    );
  });
});

describe('the root redirect in next.config', () => {
  it('sends / to /dashboard with a temporary redirect, before any page renders', async () => {
    const { default: config } = (await import('../../../next.config.mjs')) as {
      default: { redirects: () => Promise<unknown[]> };
    };
    expect(await config.redirects()).toEqual([
      { source: '/', destination: '/dashboard', permanent: false },
    ]);
  });
});
