/**
 * The overview, the project history and the notification bell say where advisory data comes from. In the sample-data demo the
 * advisories are invented, so none of the three says it (the notice of the demo says they are invented); a production page keeps it.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import type { ReactNode } from 'react';
import { i18nWrapper } from '../helpers/i18n';
import { DemoModeProvider } from '@/app/lib/demo-mode-context';
import { OverviewTable } from '@/app/dashboard/OverviewTable';
import { buildInbox, type FindingItem } from '@/app/dashboard/inbox/model';
import HistoryPanel from '@/app/dashboard/projects/HistoryPanel';
import type { HistoryApi } from '@/app/dashboard/projects/history-api';
import { getMessages } from '@/app/lib/i18n/messages';
import { FINDING_NOTIFICATION_TYPE } from '@/app/lib/notifications/finding-notification-type';
import {
  NotificationBell,
  type BellNotification,
} from '@/app/components/notifications/NotificationBell';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));
vi.mock('@/hooks/useNotificationSignal', () => ({
  useNotificationSignal: () => undefined,
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const wrap = (demo: boolean) => {
  const I18n = i18nWrapper('en');
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <DemoModeProvider enabled={demo}>
        <I18n>{children}</I18n>
      </DemoModeProvider>
    );
  };
};

const finding: FindingItem = {
  id: 'f1',
  ecosystem: 'npm',
  name: 'demo-pkg',
  version: '1.0.0',
  isMalicious: false,
  openedAt: '2026-11-16T05:48:00Z',
  firstSeenAt: '2026-11-16T05:48:00Z',
  resolvedAt: null,
  acknowledgedAt: null,
  project: { id: 'p-1', name: 'Web App', slug: 'web-app' },
  advisory: { id: 'DEMO-VULN-0001', summary: 'Sample', withdrawn: false },
  advisoryCount: 1,
  advisories: [
    {
      id: 'DEMO-VULN-0001',
      summary: 'Sample',
      withdrawn: false,
      isMalicious: false,
      severity: 3,
      severitySource: 'ghsa',
    },
  ],
};

describe('the overview', () => {
  it('names its data source in a production page and not in the demo', () => {
    render(<OverviewTable items={buildInbox([finding], [])} teamId="t1" />, {
      wrapper: wrap(false),
    });
    expect(screen.getByTestId('advisory-attribution')).toBeTruthy();
    cleanup();
    const demo = render(
      <OverviewTable items={buildInbox([finding], [])} teamId="t1" />,
      { wrapper: wrap(true) }
    );
    // no source line, and no empty paragraph left behind
    expect(screen.queryByTestId('advisory-attribution')).toBeNull();
    expect(demo.container.querySelectorAll('p.text-xs')).toHaveLength(0);
  });

  it('keeps the note on computed scores in the demo, because that note is about the scores it shows', () => {
    const scored: FindingItem = {
      ...finding,
      advisories: [
        {
          ...finding.advisories![0]!,
          severitySource: 'cvss',
          cvss: [
            {
              version: '3.1',
              vector: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H',
              baseScore: 9.8,
            },
          ],
        },
      ],
    };
    render(<OverviewTable items={buildInbox([scored], [])} teamId="t1" />, {
      wrapper: wrap(true),
    });
    expect(screen.getByTestId('cvss-attribution')).toBeTruthy();
    expect(screen.getByTestId('advisory-attribution').textContent).not.toMatch(
      /OSV/
    );
  });
});

describe('the project history', () => {
  const api = (): HistoryApi =>
    ({
      listHistory: vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        data: {
          items: [
            {
              id: 'i1',
              ecosystem: 'npm',
              name: 'left-pad',
              version: '1.0.0',
              firstSeenAt: '2026-11-01T12:00:00.000Z',
              openedAt: '2026-11-01T12:00:00.000Z',
              resolvedAt: '2026-11-10T12:00:00.000Z',
              isMalicious: false,
              acknowledgedAt: null,
              acknowledgedBy: null,
              advisoryCount: 1,
              advisories: [
                {
                  id: 'GHSA-aaaa',
                  summary: 'a summary',
                  withdrawn: false,
                  isMalicious: false,
                },
              ],
            },
          ],
          nextCursor: null,
        },
      }),
    }) as HistoryApi;
  const open = () =>
    fireEvent.click(
      screen.getByRole('button', {
        name: getMessages('en').projects.history.title,
      })
    );

  it('names the source in a production page and not in the demo', async () => {
    render(
      <HistoryPanel
        projectId="11111111-1111-4111-8111-111111111111"
        api={api()}
      />,
      { wrapper: wrap(false) }
    );
    open();
    expect(await screen.findByTestId('history-attribution')).toBeTruthy();
    cleanup();
    render(
      <HistoryPanel
        projectId="11111111-1111-4111-8111-111111111111"
        api={api()}
      />,
      { wrapper: wrap(true) }
    );
    open();
    await screen.findByText('a summary');
    expect(screen.queryByTestId('history-attribution')).toBeNull();
  });
});

describe('the notification bell', () => {
  const note: BellNotification = {
    id: 'n1',
    type: FINDING_NOTIFICATION_TYPE,
    severity: 'MEDIUM',
    title: 'Vulnerable dependency (web)',
    body: '- left-pad@1.3.0 (GHSA-aaaa-bbbb-cccc) Prototype pollution',
    link: '/dashboard/projects/p1',
    createdAt: '2026-12-01T00:00:00.000Z',
    readAt: null,
  };
  const serve = () =>
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const ok = (body: unknown) =>
          ({ ok: true, status: 200, json: async () => body }) as Response;
        return url.startsWith('/api/notifications/unread-count')
          ? ok({ count: 1 })
          : ok({ items: [note], nextCursor: null });
      })
    );
  const open = async () => {
    fireEvent.click(
      await screen.findByRole('button', { name: /^Notifications/ })
    );
    await screen.findByText('Vulnerable dependency (web)');
  };

  it('names the source in a production page and not in the demo', async () => {
    serve();
    render(<NotificationBell />, { wrapper: wrap(false) });
    await open();
    expect(await screen.findByTestId('bell-advisory-attribution')).toBeTruthy();
    cleanup();
    serve();
    render(<NotificationBell />, { wrapper: wrap(true) });
    await open();
    await waitFor(() =>
      expect(screen.queryByTestId('bell-advisory-attribution')).toBeNull()
    );
  });
});
