/**
 * WCAG 2.2 AA fixes that show in the accessibility tree (W1, 2026-12-05): a table's name (1.3.1), an aria-controls
 * that points at nothing while the disclosure is closed (4.1.2), and the palette's result count (4.1.3).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { connection } from '../helpers/github-fixtures';
import { i18nWrapper } from '../helpers/i18n';
import ConnectionCard from '@/app/dashboard/settings/github/ConnectionCard';
import OsvStatusView from '@/app/dashboard/admin/OsvStatusView';
import { NavigationPalette } from '@/app/dashboard/NavigationPalette';
import { ErrorBoundary } from '@/app/components/ui/ErrorBoundary';
import { getMessages } from '@/app/lib/i18n/messages';
import type { Locale } from '@/app/lib/i18n/locale';
import type { AdminApi } from '@/app/dashboard/admin/api';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));
const auth = {
  user: { role: 'ADMIN' } as null | { role: string },
  loading: false,
};
vi.mock('@/hooks/useAuth', () => ({ useAuth: () => auth }));

beforeEach(() => {
  document.cookie = 'ceviora_locale=; Max-Age=0; Path=/';
});
afterEach(cleanup);

const LOCALES: Locale[] = ['ja', 'en'];

describe('/dashboard/admin/osv: the runs table has a name (1.3.1)', () => {
  it.each(LOCALES)('%s', async locale => {
    const api = {
      osvStatus: vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        data: {
          staleAfterMs: 7_200_000,
          ecosystems: [],
          runs: [
            {
              id: 'r-1',
              ecosystem: 'npm',
              status: 'succeeded',
              startedAt: '2026-11-13T00:00:00.000Z',
              finishedAt: '2026-11-13T00:05:00.000Z',
              advisoryCount: 1,
              skippedCount: 0,
              error: null,
              errorRedacted: false,
              rematchedAt: null,
            },
          ],
        },
      }),
    } as unknown as AdminApi;
    render(<OsvStatusView api={api} />, { wrapper: i18nWrapper(locale) });
    const title = getMessages(locale).admin.osv.runsTitle;
    expect(await screen.findByRole('table', { name: title })).toBeTruthy();
  });
});

describe('aria-controls only while the disclosure it names exists (4.1.2)', () => {
  const card = (c: ReturnType<typeof connection>) =>
    render(
      <ConnectionCard
        connection={c}
        busyRepos={new Set()}
        onToggle={vi.fn()}
        onWorkflowScan={vi.fn()}
      />,
      { wrapper: i18nWrapper('ja') }
    );

  it('GitHub: the turn-on button', () => {
    card(
      connection({ workflowScanAvailable: true, workflowScanEnabledAt: null })
    );
    const button = screen.getByRole('button', {
      name: 'workflow の点検を有効にする',
    });
    expect(button).not.toHaveAttribute('aria-controls');
    fireEvent.click(button);
    const id = button.getAttribute('aria-controls');
    expect(id).toBeTruthy();
    expect(document.getElementById(id!)).toBe(
      screen.getByTestId('workflow-disclosure')
    );
  });

  it('GitHub: the turn-off button', () => {
    card(
      connection({
        workflowScanAvailable: true,
        workflowScanEnabledAt: '2026-11-12T03:04:00.000Z',
      })
    );
    const button = screen.getByRole('button', {
      name: 'workflow の点検を無効にする',
    });
    expect(button).not.toHaveAttribute('aria-controls');
    fireEvent.click(button);
    const id = button.getAttribute('aria-controls');
    expect(id).toBeTruthy();
    expect(document.getElementById(id!)).toBe(
      screen.getByTestId('workflow-disable-confirm')
    );
  });

  it('error boundary: the details button', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const Boom = (): never => {
      throw new Error('boom');
    };
    render(
      <ErrorBoundary showDetails>
        <Boom />
      </ErrorBoundary>,
      { wrapper: i18nWrapper('en') }
    );
    const button = screen.getByRole('button', { expanded: false });
    expect(button).not.toHaveAttribute('aria-controls');
    fireEvent.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect(
      document.getElementById(button.getAttribute('aria-controls')!)
    ).not.toBeNull();
    spy.mockRestore();
  });
});

describe('the palette says how many results there are (4.1.3)', () => {
  const open = (locale: Locale) =>
    render(<NavigationPalette open onOpenChange={vi.fn()} role="USER" />, {
      wrapper: i18nWrapper(locale),
    });

  it.each(LOCALES)(
    '%s: one status region that is there from the start',
    locale => {
      open(locale);
      const status = screen.getByRole('status');
      // nothing typed yet: every item matches, and the count is in the region
      expect(status.textContent).toMatch(/\d/);
      expect(within(status).getByText(/\d/)).toHaveClass('sr-only');
      expect(screen.getAllByRole('status')).toHaveLength(1);
    }
  );

  it.each(LOCALES)(
    '%s: the count follows the query, and the same region carries "no match"',
    async locale => {
      const m = getMessages(locale);
      open(locale);
      const region = screen.getByRole('status');
      const input = screen.getByRole('combobox');
      const count = screen.getAllByRole('option').length;
      expect(region).toHaveTextContent(String(count));
      fireEvent.change(input, { target: { value: 'xyz' } });
      await waitFor(() =>
        expect(screen.getByRole('status')).toHaveTextContent(
          m.commands.noResults.replace('{query}', 'xyz')
        )
      );
      expect(screen.getByRole('status')).toBe(region);
      expect(
        screen.getAllByText(m.commands.noResults.replace('{query}', 'xyz'))
      ).toHaveLength(1);
    }
  );

  it('en: one result is singular', () => {
    open('en');
    fireEvent.change(screen.getByRole('combobox'), {
      target: { value: 'Overview' },
    });
    expect(screen.getByRole('status')).toHaveTextContent('1 result available');
    expect(screen.getByRole('status')).not.toHaveTextContent('results');
  });
});
