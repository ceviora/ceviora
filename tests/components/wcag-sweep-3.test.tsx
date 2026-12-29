/**
 * The 18-screen sweep of 2026-12-06 (Opus): a control that is replaced or opens a form somewhere else moves the focus
 * with it (WCAG 2.4.3); the OSV runs table scrolls as a named, focusable region (2.1.1, 4.1.2); the search button's
 * label is not cut by the shortcut hint at sm (1.4.10).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  configure,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import type { ReactElement } from 'react';
import { i18nWrapper } from '../helpers/i18n';
import { getMessages } from '@/app/lib/i18n/messages';
import { NotificationsCard } from '@/app/dashboard/settings/NotificationsCard';
import VendorsAdmin from '@/app/dashboard/admin/VendorsAdmin';
import NewsFeedsAdmin from '@/app/dashboard/admin/NewsFeedsAdmin';
import OsvStatusView from '@/app/dashboard/admin/OsvStatusView';
import { SearchButton } from '@/app/dashboard/SearchButton';
import SetupPanel from '@/app/dashboard/projects/SetupPanel';
import type { AdminApi } from '@/app/dashboard/admin/api';
import type { AdminVendor } from '@/app/dashboard/admin/model';
import type {
  NewsFeedView,
  NewsFeedsApi,
  NewsFeedsPayload,
} from '@/app/dashboard/admin/news-feeds-api';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));
const auth = {
  user: { name: 'N', email: 'n@example.com', role: 'SUPER_ADMIN' },
  loading: false,
};
vi.mock('@/hooks/useAuth', () => ({ useAuth: () => auth }));

// Room for a loaded machine: findBy* / waitFor wait up to 3 s here (the default 1 s was hit once at 1156 ms, CRO-3)
configure({ asyncUtilTimeout: 3000 });

const ja = getMessages('ja');
const render = (ui: ReactElement) =>
  rtlRender(ui, { wrapper: i18nWrapper('ja') });
const ok = <T,>(data: T) => ({ ok: true as const, status: 200, data });
const active = () => document.activeElement as HTMLElement | null;

beforeEach(() => {
  auth.user = { name: 'N', email: 'n@example.com', role: 'SUPER_ADMIN' };
  auth.loading = false;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------- M-1
describe('notification destinations: change / keep the saved URL (M-1)', () => {
  const preferences = {
    preferences: [
      {
        channel: 'EMAIL',
        isEnabled: true,
        settings: {
          email: null,
          digestEnabled: false,
          digestFrequency: 'daily',
        },
        severityFilter: [],
      },
      {
        channel: 'SLACK',
        isEnabled: true,
        settings: {
          webhookUrlSet: true,
          webhookUrlLast4: 'XXXX',
          channel: '#sec',
        },
        severityFilter: [],
      },
      {
        channel: 'WEBHOOK',
        isEnabled: true,
        settings: {
          urlSet: true,
          urlLast4: '3456',
          headerNames: [],
          method: 'POST',
          includeMetadata: true,
        },
        severityFilter: [],
      },
    ],
  };
  async function open() {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) =>
        String(input) === '/api/notifications/preferences'
          ? new Response(JSON.stringify(preferences), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            })
          : new Response('{}', { status: 404 })
      )
    );
    render(<NotificationsCard />);
    const changes = await screen.findAllByRole('button', {
      name: new RegExp(`^${ja.settings.notify.change}`),
    });
    expect(changes).toHaveLength(2);
    return changes;
  }

  it.each([0, 1])(
    'destination %i: Change puts the focus in the URL field that replaced it, Keep puts it back on Change',
    async index => {
      const changes = await open();
      const change = changes[index]!;
      const fieldId = change.id;
      change.focus();
      fireEvent.click(change);
      await waitFor(() => expect(active()?.tagName).toBe('INPUT'));
      const field = active() as HTMLInputElement;
      expect(field.id).toBe(fieldId);
      expect(field.type).toBe('url');

      const keep = screen.getAllByRole('button', {
        name: ja.settings.notify.keepSaved,
      })[0]!;
      keep.focus();
      fireEvent.click(keep);
      await waitFor(() => expect(active()?.tagName).toBe('BUTTON'));
      expect(active()?.id).toBe(fieldId);
      expect(active()?.textContent).toContain(ja.settings.notify.change);
    }
  );
});

// ---------------------------------------------------------------- M-2
const feed = (over: Partial<NewsFeedView> = {}): NewsFeedView =>
  ({
    id: 'f-1',
    name: 'CISA',
    url: 'https://www.cisa.gov/feed.xml',
    feedType: 'RSS',
    isActive: true,
    lastFetchedAt: null,
    lastSuccessAt: null,
    lastErrorMessage: null,
    lastItemCount: 0,
    ...over,
  }) as NewsFeedView;
const payload = (): NewsFeedsPayload => ({
  allowedDomains: ['cisa.gov'],
  limit: 30,
  crawl: {
    userAgent: 'Ceviora-RSS/0.1.0 (+https://ops.example/contact)',
    intervalMinutes: 30,
    contactConfigured: true,
  },
  feeds: [feed()],
});
const feedsApi = (): NewsFeedsApi =>
  ({
    listNewsFeeds: vi.fn().mockResolvedValue(ok(payload())),
    createNewsFeed: vi.fn().mockResolvedValue(ok(feed({ id: 'f-new' }))),
    updateNewsFeed: vi.fn().mockResolvedValue(ok(feed())),
    deleteNewsFeed: vi.fn().mockResolvedValue(ok(true as const)),
  }) as NewsFeedsApi;

describe('news feeds: Register a feed (M-2, CRO-2)', () => {
  it('opening the form puts the focus on its heading (what comes before the fields is not skipped); Cancel gives it to the page heading', async () => {
    const t = ja.admin.newsFeeds;
    render(<NewsFeedsAdmin api={feedsApi()} />);
    const create = await screen.findByRole('button', { name: t.create });
    create.focus();
    fireEvent.click(create);
    const form = await screen.findByRole('form', { name: t.formTitle });
    const heading = within(form).getByRole('heading', {
      level: 2,
      name: t.formTitle,
    });
    await waitFor(() => expect(active()).toBe(heading));
    expect(heading.getAttribute('tabindex')).toBe('-1');

    const cancel = within(form).getByRole('button', { name: t.cancel });
    cancel.focus();
    fireEvent.click(cancel);
    await waitFor(() =>
      expect(screen.queryByRole('form', { name: t.formTitle })).toBeNull()
    );
    await waitFor(() =>
      expect(active()).toBe(
        screen.getByRole('heading', { level: 1, name: t.title })
      )
    );
  });
});

// ---------------------------------------------------------------- M-3
const vendor = (over: Partial<AdminVendor> = {}): AdminVendor => ({
  id: 'v-1',
  slug: 'acme',
  displayName: 'Acme',
  aliases: ['Acme Cloud'],
  domains: ['acme.example'],
  domainsValid: true,
  sources: [{ url: 'https://acme.example/feed.xml', kind: 'rss' }],
  revokePlaybook: [{ text: 'Rotate the keys' }],
  updatedAt: '2026-11-01T00:00:00.000Z',
  ...over,
});
const adminApi = (over: Partial<AdminApi> = {}): AdminApi =>
  ({
    listVendors: vi
      .fn()
      .mockResolvedValue(
        ok([vendor(), vendor({ id: 'v-2', slug: 'zeta', displayName: 'Zeta' })])
      ),
    createVendor: vi.fn().mockResolvedValue(ok({ id: 'v-new' })),
    updateVendor: vi.fn().mockResolvedValue(ok({ id: 'v-1' })),
    createIncident: vi.fn(),
    osvStatus: vi.fn(),
    ...over,
  }) as AdminApi;

describe('vendor catalog: Create and Edit (M-3)', () => {
  const t = ja.admin.vendors;

  it('Create: the focus goes to the form heading, and the next field follows it', async () => {
    render(<VendorsAdmin api={adminApi()} />);
    const create = await screen.findByRole('button', { name: t.create });
    create.focus();
    fireEvent.click(create);
    const form = await screen.findByRole('form');
    const heading = within(form).getByRole('heading', { level: 2 });
    await waitFor(() => expect(active()).toBe(heading));
    expect(heading.textContent).toContain(t.create);
    expect(heading.getAttribute('tabindex')).toBe('-1');
  });

  it('Edit on the last row: the focus goes to the form heading above the list (not left on the row button)', async () => {
    render(<VendorsAdmin api={adminApi()} />);
    const list = await screen.findByRole('list', { name: t.listLabel });
    const edits = within(list).getAllByRole('button', {
      name: new RegExp(t.edit),
    });
    const last = edits[edits.length - 1]!;
    last.focus();
    fireEvent.click(last);
    const form = await screen.findByRole('form');
    const heading = within(form).getByRole('heading', { level: 2 });
    await waitFor(() => expect(active()).toBe(heading));
    expect(heading.textContent).toContain('Zeta');
  });

  it('Edit of another vendor while one is open: the new form takes the focus again', async () => {
    render(<VendorsAdmin api={adminApi()} />);
    const list = await screen.findByRole('list', { name: t.listLabel });
    const edits = within(list).getAllByRole('button', {
      name: new RegExp(t.edit),
    });
    fireEvent.click(edits[0]!);
    await waitFor(() => expect(active()?.textContent).toContain('Acme'));
    edits[1]!.focus();
    fireEvent.click(edits[1]!);
    await waitFor(() => expect(active()?.textContent).toContain('Zeta'));
    expect(active()?.tagName).toBe('H2');
  });
});

// ---------------------------------------------------------------- M-4
describe('OSV runs table (M-4)', () => {
  it('scrolls sideways as a named region that the keyboard can reach', async () => {
    auth.user = { name: 'N', email: 'n@example.com', role: 'ADMIN' };
    const api = adminApi({
      osvStatus: vi.fn().mockResolvedValue(
        ok({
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
        })
      ),
    });
    render(
      <OsvStatusView
        api={api}
        now={() => new Date('2026-11-13T01:00:00.000Z').getTime()}
      />
    );
    const table = await screen.findByRole('table');
    const scroller = table.parentElement!;
    expect(scroller.className).toContain('overflow-x-auto');
    expect(scroller.getAttribute('role')).toBe('region');
    expect(scroller.getAttribute('tabindex')).toBe('0');
    // (the section around it has the same name, as on the team screen)
    expect(
      screen.getAllByRole('region', { name: ja.admin.osv.runsTitle })
    ).toContain(scroller);
  });
});

// ---------------------------------------------------------------- L-4
describe('search button at sm (L-4)', () => {
  it.each(['ja', 'en'] as const)(
    'the ⌘K hint shows from md only, so the label has the room at sm (%s)',
    locale => {
      rtlRender(<SearchButton onOpen={() => {}} />, {
        wrapper: i18nWrapper(locale),
      });
      const kbd = screen
        .getByRole('button', { name: getMessages(locale).nav.search })
        .querySelector('kbd')!;
      expect(kbd).toHaveClass('hidden', 'md:inline');
      expect(kbd).not.toHaveClass('sm:inline');
    }
  );
});

// ---------------------------------------------------------------- CRO-1
/** A sideways-scrolling box is a named region with tabindex 0 (the SCROLL_X rule), whatever is inside it. */
function expectScrollRegion(box: HTMLElement, name: string) {
  expect(box.className).toContain('overflow-x-auto');
  expect(box.getAttribute('role')).toBe('region');
  expect(box.getAttribute('tabindex')).toBe('0');
  expect(screen.getAllByRole('region', { name })).toContain(box);
}
const focusables = (box: HTMLElement) =>
  box.querySelectorAll(
    'a[href], button, input, select, textarea, [tabindex]:not([tabindex="-1"])'
  );

describe('scroll regions that have nothing focusable inside for some roles (CRO-1)', () => {
  it('news feeds as ADMIN (no actions column): the table box is a named, focusable region', async () => {
    auth.user = { name: 'N', email: 'n@example.com', role: 'ADMIN' };
    const t = ja.admin.newsFeeds;
    render(<NewsFeedsAdmin api={feedsApi()} />);
    const table = await screen.findByRole('table', { name: t.listLabel });
    // the situation of the finding: nothing inside takes the focus
    expect(
      screen.queryByRole('button', { name: /停止|登録を解除/ })
    ).toBeNull();
    const box = table.parentElement!;
    expect(focusables(box)).toHaveLength(0);
    expectScrollRegion(box, t.listLabel);
  });

  it('news feeds as SUPER_ADMIN: the same region (the buttons inside do not replace it)', async () => {
    const t = ja.admin.newsFeeds;
    render(<NewsFeedsAdmin api={feedsApi()} />);
    const table = await screen.findByRole('table', { name: t.listLabel });
    expectScrollRegion(table.parentElement!, t.listLabel);
  });

  it.each([false, true])(
    'the workflow snippet on the setup panel (canManage %s): the pre is a named, focusable region',
    canManage => {
      render(<SetupPanel canManage={canManage} />);
      const name = ja.projects.setupWorkflowCode;
      const pre = document.querySelector('pre')!;
      expect(focusables(pre)).toHaveLength(0);
      expectScrollRegion(pre, name);
      // CRO-5: the pre is not a second region under the section's heading
      expect(
        screen.getAllByRole('region', { name: ja.projects.setupWorkflowTitle })
      ).not.toContain(pre);
      expect(screen.getAllByRole('region', { name })).toHaveLength(1);
    }
  );
});
