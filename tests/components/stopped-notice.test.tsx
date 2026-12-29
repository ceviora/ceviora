/** What is off is said above the overview and the inbox, empty or not (StoppedNotice). */
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import InboxContent from '@/app/dashboard/inbox/InboxContent';
import OverviewView from '@/app/dashboard/OverviewView';
import VendorsContent from '@/app/dashboard/vendors/VendorsContent';
import type { VendorsApi } from '@/app/dashboard/vendors/api';
import { StoppedNotice } from '@/app/dashboard/StoppedNotice';
import {
  inboxApi,
  readFindingsPage,
  type InboxApi,
} from '@/app/dashboard/inbox/api';
import type { InboxData } from '@/app/dashboard/inbox/useInbox';
import { I18nProvider } from '@/app/lib/i18n/I18nProvider';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/dashboard',
  useSearchParams: () => new URLSearchParams(),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const PAGE = {
  findings: [],
  truncated: false,
  nextCursor: null,
  limit: 200,
  counts: { malicious: 0, vulnerable: 0 },
};
const ok = <T,>(data: T) =>
  Promise.resolve({ ok: true as const, status: 200, data });

const api = (noticesOff: boolean, watchOff: boolean, noVendors = false) =>
  ({
    listTeams: () => ok([{ id: 't1', name: 'Team', role: 'MEMBER' }]),
    listFindings: () => ok({ ...PAGE, ...(noticesOff ? { noticesOff } : {}) }),
    listOpenIncidents: () =>
      ok({
        incidents: [],
        truncated: false,
        ...(watchOff ? { watchOff } : {}),
        ...(noVendors ? { noVendors } : {}),
      }),
    listIncidents: () => ok({ incidents: [], truncated: false }),
    listWorkflowFindings: () =>
      ok({ enabled: true, stopped: false, findings: [], truncated: false }),
    listProjects: () => ok([]),
    countProjects: () => ok(0),
    countVendors: () => ok(0),
    acknowledge: vi.fn(),
    acknowledgeFinding: vi.fn(),
  }) as unknown as InboxApi;

/** With one project that is checked, so that the empty text is about what was found. */
const projectsApi = (base: InboxApi): InboxApi => ({
  ...base,
  listProjects: () =>
    ok([
      {
        id: 'p1',
        name: 'web',
        coverage: {
          state: 'checked' as const,
          checkedAt: null,
          workflowChecked: false,
        },
      },
    ]),
});

describe('StoppedNotice', () => {
  it.each([
    [true, false, ['notices']],
    [false, true, ['vendors']],
    [true, true, ['notices', 'vendors']],
    [false, false, []],
  ])(
    'notices off %s, vendor check off %s',
    (noticesOff, vendorWatchOff, shown) => {
      render(
        <I18nProvider initialLocale="ja">
          <StoppedNotice data={{ noticesOff, vendorWatchOff }} />
        </I18nProvider>
      );
      for (const key of ['notices', 'vendors'])
        expect(screen.queryByTestId(`stopped-${key}`) !== null).toBe(
          (shown as string[]).includes(key)
        );
      expect(screen.queryByTestId('stopped-notice') !== null).toBe(
        shown.length > 0
      );
    }
  );
});

describe('the inbox', () => {
  it('says it above an empty list', async () => {
    render(
      <I18nProvider initialLocale="ja">
        <InboxContent api={api(true, true)} />
      </I18nProvider>
    );
    expect(await screen.findByTestId('stopped-notices')).toBeInTheDocument();
    expect(screen.getByTestId('stopped-vendors')).toBeInTheDocument();
    expect(screen.getByTestId('inbox-empty')).toBeInTheDocument();
  });

  it.each([
    [
      'ja',
      '対応が必要なものはありません。',
      'ベンダーの侵害は確認していません',
      'SaaS が侵害されたとき',
    ],
    ['en', 'Nothing needs action.', 'not being checked', 'So does a breach'],
  ] as const)(
    'does not contradict the notice in the empty text (%s)',
    async (locale, clear, said, promise) => {
      render(
        <I18nProvider initialLocale={locale}>
          <InboxContent api={projectsApi(api(false, true))} />
        </I18nProvider>
      );
      const empty = await screen.findByTestId('inbox-empty');
      expect(empty).toHaveTextContent(said);
      expect(empty).not.toHaveTextContent(promise);
      if (locale === 'ja')
        expect(empty.textContent?.startsWith(clear)).toBe(false);
    }
  );

  it('is silent for a team without vendors, and promises no notice about them', async () => {
    render(
      <I18nProvider initialLocale="ja">
        <InboxContent api={projectsApi(api(false, true, true))} />
      </I18nProvider>
    );
    const empty = await screen.findByTestId('inbox-empty');
    expect(screen.queryByTestId('stopped-notice')).toBeNull();
    expect(empty).not.toHaveTextContent('SaaS が侵害されたとき');
  });

  it('says nothing when everything runs', async () => {
    render(
      <I18nProvider initialLocale="ja">
        <InboxContent api={api(false, false)} />
      </I18nProvider>
    );
    await screen.findByTestId('inbox-empty');
    expect(screen.queryByTestId('stopped-notice')).toBeNull();
  });
});

describe('the overview', () => {
  const show = (over: Partial<InboxData>, locale: 'ja' | 'en' = 'ja') => {
    const data = {
      state: 'ready',
      teams: [{ id: 't1', name: 'Team' }],
      teamId: 't1',
      selectTeam: vi.fn(),
      retry: vi.fn(),
      findings: [],
      findingCounts: PAGE.counts,
      byProject: [],
      projects: [],
      incidents: [],
      workflow: [],
      setup: { projects: 1, vendors: 1 },
      ...over,
    } as unknown as InboxData;
    return render(
      <I18nProvider initialLocale={locale}>
        <OverviewView data={data} />
      </I18nProvider>
    );
  };

  it('says it above the counts', () => {
    show({ noticesOff: true });
    const notice = screen.getByTestId('stopped-notice');
    expect(
      notice.compareDocumentPosition(screen.getByTestId('kpi-malicious')) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });

  it('gives the vendors no all-clear while their check is off', () => {
    show({ vendorWatchOff: true });
    for (const key of ['vendorConfirmed', 'vendorSuspected'])
      expect(screen.getByTestId(`kpi-${key}`)).toHaveTextContent('未確認');
    expect(screen.getByTestId('kpi-malicious')).toHaveTextContent('0');
    const vendors = screen.getByTestId('overview-vendors');
    expect(vendors).toHaveTextContent('未確認');
    expect(vendors).not.toHaveTextContent('対応不要');
    const clear = screen.getByTestId('overview-clear');
    expect(clear).toHaveTextContent('ベンダーの侵害は確認していません');
    expect(clear.querySelector('svg')).toBeNull();
  });

  it.each(['ja', 'en'] as const)(
    'does not call a CI setup fine that was not checked (%s)',
    locale => {
      show(
        {
          vendorWatchOff: true,
          projects: [
            {
              id: 'p1',
              name: 'web',
              coverage: {
                state: 'checked',
                checkedAt: null,
                workflowChecked: false,
              },
            },
          ] as InboxData['projects'],
        },
        locale
      );
      expect(screen.getByTestId('overview-clear').textContent).not.toMatch(
        /CI/
      );
    }
  );

  it('shows no "+" after "not checked" when the list was cut', () => {
    show({ vendorWatchOff: true, incidentsTruncated: true });
    expect(screen.getByTestId('kpi-vendorConfirmed').textContent).toMatch(
      /未確認$/
    );
  });

  it('promises no notice for a vendor that would be registered now', () => {
    show({ vendorCheckOff: true, setup: { projects: 1, vendors: 0 } });
    expect(screen.getByTestId('overview-setup')).toHaveTextContent(
      '通知が届きません'
    );
  });

  it('gives the all-clear when the check runs', () => {
    show({});
    expect(screen.getByTestId('kpi-vendorConfirmed')).toHaveTextContent('0');
    expect(screen.getByTestId('overview-vendors')).toHaveTextContent(
      '対応不要'
    );
    expect(
      screen.getByTestId('overview-clear').querySelector('svg')
    ).not.toBeNull();
  });
});

describe('the vendors screen', () => {
  const vendor = {
    id: 'v1',
    slug: 'acme',
    displayName: 'Acme',
    aliases: [],
    domains: [],
    sources: [],
    revokePlaybook: [],
  };
  const show = (watchOff: boolean, inventory: unknown[]) =>
    render(
      <I18nProvider initialLocale="ja">
        <VendorsContent
          api={
            {
              listTeams: () => ok([{ id: 't1', name: 'Team', role: 'OWNER' }]),
              listCatalog: () => ok([vendor]),
              listInventory: () => ok({ role: 'OWNER', vendors: inventory }),
              listIncidents: () =>
                ok({
                  incidents: [],
                  truncated: false,
                  ...(watchOff ? { watchOff } : {}),
                }),
              listCandidates: () => ok({ candidates: [], partial: false }),
            } as unknown as VendorsApi
          }
        />
      </I18nProvider>
    );

  it('says that the empty list is not an all-clear', async () => {
    show(true, [{ vendor, addedAt: '2026-12-01T00:00:00.000Z' }]);
    expect(await screen.findByTestId('incidents-empty')).toHaveTextContent(
      '確認していません'
    );
    expect(screen.getByTestId('stopped-vendors')).toBeInTheDocument();
  });

  it('promises no notice when the first vendor is added', async () => {
    show(true, []);
    expect(await screen.findByTestId('inventory-empty')).toHaveTextContent(
      '通知されません'
    );
    expect(screen.queryByTestId('stopped-notice')).toBeNull();
  });

  it('keeps its texts while the check runs', async () => {
    show(false, []);
    expect(await screen.findByTestId('inventory-empty')).toHaveTextContent(
      '侵害の情報が出たときに通知します'
    );
    expect(screen.getByTestId('incidents-empty')).toHaveTextContent(
      '事案はありません'
    );
  });
});

describe('reading the answers of the server', () => {
  it('takes only a true as off, and nothing from an older server', () => {
    expect(readFindingsPage({ ...PAGE, noticesOff: true })?.noticesOff).toBe(
      true
    );
    expect(readFindingsPage(PAGE)).not.toHaveProperty('noticesOff');
    expect(readFindingsPage({ ...PAGE, noticesOff: 'yes' })).not.toHaveProperty(
      'noticesOff'
    );
  });

  it.each(['listOpenIncidents', 'listIncidents'] as const)(
    '%s passes watchOff on',
    async name => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          Response.json({
            incidents: [],
            truncated: false,
            watchOff: true,
            noVendors: true,
          })
        )
      );
      const result = await inboxApi[name]('t1');
      expect(result.ok && result.data.watchOff).toBe(true);
      expect(result.ok && result.data.noVendors).toBe(true);
    }
  );
});
