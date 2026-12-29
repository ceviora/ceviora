/**
 * #386 LCC-3 (rest) and CRO-3 (ADR-0032 Legal): the notification bell carries the advisory attribution when it lists a
 * dependency finding (whose body holds OSV summaries), and the Japanese notes name every source, licence and URI of the
 * English line they translate.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import inbox from '@/app/lib/i18n/messages/inbox';
import notifications from '@/app/lib/i18n/messages/notifications';
import { ADVISORY_ATTRIBUTION } from '@/app/lib/supply-chain/advisory-attribution';
import { FINDING_NOTIFICATION_TYPE } from '@/app/lib/notifications/finding-notification-type';
import { FINDING_NOTIFICATION_TYPE as SERVER_FINDING_TYPE } from '@/app/lib/notifications/user-notifications';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));
vi.mock('@/hooks/useNotificationSignal', () => ({
  useNotificationSignal: () => undefined,
}));

import {
  NotificationBell,
  type BellNotification,
} from '@/app/components/notifications/NotificationBell';

const item = (type: string): BellNotification => ({
  id: 'n1',
  type,
  severity: 'MEDIUM',
  title: 'Vulnerable dependency (web)',
  body: '- left-pad@1.3.0 (GHSA-aaaa-bbbb-cccc) Prototype pollution',
  link: '/dashboard/projects/p1',
  createdAt: '2026-12-01T00:00:00.000Z',
  readAt: null,
});

function serve(items: BellNotification[]) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const ok = (body: unknown) =>
        ({ ok: true, status: 200, json: async () => body }) as Response;
      if (url.startsWith('/api/notifications/unread-count'))
        return ok({ count: items.length });
      return ok({ items, nextCursor: null });
    })
  );
}

const open = async () => {
  fireEvent.click(await screen.findByRole('button', { name: /^通知/ }));
  await screen.findByRole('heading', { name: '通知' });
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('the attribution in the bell', () => {
  it('is shown when a dependency finding is listed', async () => {
    serve([item(FINDING_NOTIFICATION_TYPE)]);
    render(<NotificationBell />, { wrapper: i18nWrapper('ja') });
    await open();
    const note = await screen.findByTestId('bell-advisory-attribution');
    expect(note.textContent).toBe(inbox.ja.advisoryAttribution);
  });

  it('is not shown for other notifications', async () => {
    serve([item('supply_chain.submission.suspicious')]);
    render(<NotificationBell />, { wrapper: i18nWrapper('ja') });
    await open();
    await screen.findByText('Vulnerable dependency (web)');
    expect(screen.queryByTestId('bell-advisory-attribution')).toBeNull();
  });

  it('is shown when the finding is not the first item', async () => {
    serve([
      { ...item('supply_chain.submission.suspicious'), id: 'n0' },
      item(FINDING_NOTIFICATION_TYPE),
    ]);
    render(<NotificationBell />, { wrapper: i18nWrapper('ja') });
    await open();
    expect(await screen.findByTestId('bell-advisory-attribution')).toBeTruthy();
  });

  it('appears when a later page brings the first finding', async () => {
    const first = { ...item('supply_chain.submission.suspicious'), id: 'n0' };
    const second = item(FINDING_NOTIFICATION_TYPE);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const ok = (body: unknown) =>
          ({ ok: true, status: 200, json: async () => body }) as Response;
        if (url.startsWith('/api/notifications/unread-count'))
          return ok({ count: 2 });
        if (url.includes('cursor='))
          return ok({ items: [second], nextCursor: null });
        return ok({ items: [first], nextCursor: 'c1' });
      })
    );
    render(<NotificationBell />, { wrapper: i18nWrapper('ja') });
    await open();
    await screen.findByText('Vulnerable dependency (web)');
    expect(screen.queryByTestId('bell-advisory-attribution')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'さらに表示' }));
    expect(await screen.findByTestId('bell-advisory-attribution')).toBeTruthy();
  });

  it('uses the same type as the server writes', () => {
    expect(FINDING_NOTIFICATION_TYPE).toBe(SERVER_FINDING_TYPE);
  });
});

describe('the Japanese notes follow the English line', () => {
  const uris = ADVISORY_ATTRIBUTION.match(/https:\/\/[^\s)]+/g) ?? [];
  const names = [
    'OSV.dev',
    'GitHub Advisory Database',
    'PyPI Advisory Database',
    'PyPA',
    'PSF Advisory Database',
    'OpenSSF Malicious Packages',
    'CC BY 4.0',
    'Apache-2.0',
  ];

  it('the English line has the names and URIs the check uses', () => {
    expect(uris.length).toBeGreaterThanOrEqual(3);
    for (const name of names) expect(ADVISORY_ATTRIBUTION).toContain(name);
  });

  it.each([
    ['inbox', () => inbox.ja.advisoryAttribution],
    ['bell', () => notifications.ja.advisoryAttribution],
  ])(
    'the %s note in Japanese names every source, licence and URI',
    (_n, ja) => {
      for (const part of [...uris, ...names]) expect(ja()).toContain(part);
    }
  );

  it('the notice that summaries may be shortened is in both languages', () => {
    expect(ADVISORY_ATTRIBUTION).toContain('shortened');
    expect(inbox.ja.advisoryAttribution).toContain('短く');
    expect(notifications.ja.advisoryAttribution).toContain('短く');
  });

  it('the English notes are the line itself', () => {
    expect(inbox.en.advisoryAttribution).toBe(ADVISORY_ATTRIBUTION);
    expect(notifications.en.advisoryAttribution).toBe(ADVISORY_ATTRIBUTION);
  });
});
