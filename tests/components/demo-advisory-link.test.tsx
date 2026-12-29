/**
 * In the sample-data demo the advisories are invented, so the inbox does not link them to osv.dev (which has no page for them).
 * A production install links them as before.
 */
import { cleanup, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import InboxContent from '@/app/dashboard/inbox/InboxContent';
import type { InboxApi } from '@/app/dashboard/inbox/api';
import type { FindingItem } from '@/app/dashboard/inbox/model';
import { DemoModeProvider } from '@/app/lib/demo-mode-context';
import { I18nProvider } from '@/app/lib/i18n/I18nProvider';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));

afterEach(cleanup);

const ok = <T,>(data: T) => ({ ok: true as const, status: 200, data });

const finding: FindingItem = {
  id: 'f1',
  ecosystem: 'npm',
  name: 'demo-pkg',
  version: '1.0.0',
  isMalicious: true,
  openedAt: '2026-11-12T00:00:00Z',
  firstSeenAt: '2026-11-12T00:00:00Z',
  resolvedAt: null,
  acknowledgedAt: null,
  project: { id: 'p1', name: 'Web App', slug: 'web' },
  advisory: {
    id: 'MAL-DEMO-0001',
    summary: 'Sample',
    aliases: [],
    withdrawn: false,
  },
};

const api = (): InboxApi => ({
  listTeams: vi.fn(async () => ok([{ id: 't1', name: 'Platform' }])),
  listFindings: vi.fn(async () =>
    ok({
      findings: [finding],
      truncated: false,
      nextCursor: null,
      limit: 200,
      counts: { malicious: 1, vulnerable: 0 },
    })
  ),
  listIncidents: vi.fn(async () => ok({ incidents: [], truncated: false })),
  listOpenIncidents: vi.fn(async () => ok({ incidents: [], truncated: false })),
  acknowledge: vi.fn(async () => ok(null)),
  acknowledgeFinding: vi.fn(async () => 'ok' as const),
  countProjects: vi.fn(async () => ok(1)),
  countVendors: vi.fn(async () => ok(1)),
  listWorkflowFindings: vi.fn(async () =>
    ok({ enabled: false, stopped: false, findings: [], truncated: false })
  ),
});

const wrap = (demo: boolean | undefined) =>
  function Wrapper({ children }: { children: ReactNode }) {
    const inner = <I18nProvider initialLocale="en">{children}</I18nProvider>;
    return demo === undefined ? (
      inner
    ) : (
      <DemoModeProvider enabled={demo}>{inner}</DemoModeProvider>
    );
  };

describe('the advisory link of the inbox', () => {
  it('is not made in the demo', async () => {
    render(<InboxContent api={api()} />, { wrapper: wrap(true) });
    const item = await screen.findByTestId('inbox-item');
    expect(
      within(item).queryByRole('link', { name: /MAL-DEMO-0001/ })
    ).toBeNull();
    expect(item.innerHTML).not.toContain('osv.dev');
    // nor does the page say that its advisories come from a real database
    expect(screen.queryByTestId('advisory-attribution')).toBeNull();
  });

  it('is made where this is not the demo (provider off, or none)', async () => {
    for (const demo of [false, undefined]) {
      cleanup();
      render(<InboxContent api={api()} />, { wrapper: wrap(demo) });
      const item = await screen.findByTestId('inbox-item');
      expect(
        within(item).getByRole('link', { name: /MAL-DEMO-0001/ })
      ).toHaveAttribute('href', 'https://osv.dev/vulnerability/MAL-DEMO-0001');
    }
  });
});
