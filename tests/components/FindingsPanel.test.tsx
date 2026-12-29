/**
 * The findings section of the project screen: it reads the team's findings narrowed to the project, never offers
 * "Open the project" (the same page), says a failure as a failure (not as "nothing recorded"), acknowledges like the
 * inbox, and pages without repeating a finding.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import FindingsPanel from '@/app/dashboard/projects/FindingsPanel';
import ProjectDetailView from '@/app/dashboard/projects/ProjectDetailView';
import type { FindingsApi } from '@/app/dashboard/projects/findings-api';
import type { FindingsPage } from '@/app/dashboard/inbox/api';
import type { FindingItem } from '@/app/dashboard/inbox/model';
import { getMessages } from '@/app/lib/i18n/messages';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));

afterEach(cleanup);

const m = getMessages('ja');
const TEAM = 'team-1';
const PROJECT = '11111111-1111-4111-8111-111111111111';

const finding = (over: Partial<FindingItem> = {}): FindingItem => ({
  id: 'f1',
  ecosystem: 'npm',
  name: 'uuid',
  version: '8.3.2',
  isMalicious: false,
  openedAt: '2026-11-16T05:48:00Z',
  firstSeenAt: '2026-11-16T05:48:00Z',
  resolvedAt: null,
  acknowledgedAt: null,
  project: { id: PROJECT, name: 'Web App', slug: 'web-app' },
  advisory: { id: 'GHSA-w5hq-g745-h8pq', summary: 'x', withdrawn: false },
  ...over,
});

const page = (
  findings: FindingItem[],
  over: Partial<FindingsPage> = {}
): FindingsPage => ({
  findings,
  truncated: false,
  nextCursor: null,
  limit: 200,
  counts: { malicious: 0, vulnerable: findings.length },
  ...over,
});

function makeApi(over: Partial<FindingsApi> = {}) {
  return {
    listProjectFindings: vi
      .fn()
      .mockResolvedValue({ ok: true, status: 200, data: page([finding()]) }),
    acknowledgeFinding: vi.fn().mockResolvedValue('ok'),
    ...over,
  } as FindingsApi & {
    listProjectFindings: ReturnType<typeof vi.fn>;
    acknowledgeFinding: ReturnType<typeof vi.fn>;
  };
}

const show = (api: FindingsApi) =>
  render(<FindingsPanel teamId={TEAM} projectId={PROJECT} api={api} />, {
    wrapper: i18nWrapper(),
  });

describe('FindingsPanel', () => {
  it('reads the team findings narrowed to the project and shows them without a link back to the project', async () => {
    const api = makeApi();
    show(api);
    expect(await screen.findByText('uuid@8.3.2')).toBeTruthy();
    expect(api.listProjectFindings).toHaveBeenCalledWith(
      TEAM,
      PROJECT,
      expect.anything()
    );
    expect(screen.queryByText(m.inbox.openProject)).toBeNull();
    expect(screen.getByTestId('findings-count').textContent).toContain('1');
  });

  it('says a failure as a failure and retries', async () => {
    const api = makeApi({
      listProjectFindings: vi
        .fn()
        .mockResolvedValueOnce({ ok: false, status: 500 })
        .mockResolvedValue({ ok: true, status: 200, data: page([]) }),
    });
    show(api);
    expect(await screen.findByTestId('findings-error')).toBeTruthy();
    expect(screen.queryByTestId('findings-empty')).toBeNull();
    fireEvent.click(screen.getByText(m.projects.findings.retry));
    expect(await screen.findByTestId('findings-empty')).toBeTruthy();
  });

  it('offers acknowledging only for a removed malicious version, and reads again after it', async () => {
    const removed = finding({
      id: 'f2',
      name: 'evil',
      version: '1.0.0',
      isMalicious: true,
      resolvedAt: '2026-11-17T00:00:00Z',
    });
    const api = makeApi({
      listProjectFindings: vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        data: page([finding(), removed]),
      }),
    });
    show(api);
    await screen.findByText('evil@1.0.0');
    const buttons = screen.getAllByRole('button', {
      name: new RegExp(m.inbox.acknowledge),
    });
    expect(buttons).toHaveLength(1);
    fireEvent.click(buttons[0]!);
    await waitFor(() =>
      expect(api.acknowledgeFinding).toHaveBeenCalledWith(TEAM, 'f2')
    );
    await waitFor(() =>
      expect(api.listProjectFindings).toHaveBeenCalledTimes(2)
    );
  });

  it('says "still installed" when acknowledging is refused with 409', async () => {
    const api = makeApi({
      listProjectFindings: vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        data: page([
          finding({
            isMalicious: true,
            resolvedAt: '2026-11-17T00:00:00Z',
          }),
        ]),
      }),
      acknowledgeFinding: vi.fn().mockResolvedValue('still-installed'),
    });
    show(api);
    fireEvent.click(
      await screen.findByRole('button', {
        name: new RegExp(m.inbox.acknowledge),
      })
    );
    expect(await screen.findByText(m.inbox.stillInstalled)).toBeTruthy();
  });

  it('loads more without repeating a finding, and says a failed page', async () => {
    const api = makeApi({
      listProjectFindings: vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          data: page([finding({ id: 'a', name: 'a' })], {
            nextCursor: 'c1',
            truncated: true,
          }),
        })
        .mockResolvedValueOnce({ ok: false, status: 500 })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          data: page([
            finding({ id: 'a', name: 'a' }),
            finding({ id: 'b', name: 'b' }),
          ]),
        }),
    });
    show(api);
    await screen.findByText('a@8.3.2');
    fireEvent.click(screen.getByText(m.inbox.loadMore));
    expect(await screen.findByText(m.inbox.loadMoreFailed)).toBeTruthy();
    fireEvent.click(screen.getByText(m.inbox.loadMore));
    expect(await screen.findByText('b@8.3.2')).toBeTruthy();
    expect(screen.getAllByText('a@8.3.2')).toHaveLength(1);
    expect(api.listProjectFindings).toHaveBeenLastCalledWith(
      TEAM,
      PROJECT,
      undefined,
      'c1'
    );
    expect(screen.queryByText(m.inbox.loadMore)).toBeNull();
  });
});

describe('ProjectDetailView and the findings section', () => {
  it.each([
    ['a member who is not a manager', 'MEMBER' as const],
    ['an owner', 'OWNER' as const],
  ])(
    'shows the section to %s, for a project without GitHub',
    async (_, role) => {
      const findingsApi = makeApi();
      render(
        <ProjectDetailView
          state="ready"
          role={role}
          onDeleted={vi.fn()}
          findingsApi={findingsApi}
          api={{
            listTokens: vi.fn().mockResolvedValue({ ok: true, data: [] }),
            issueToken: vi.fn(),
            revokeToken: vi.fn(),
            deleteProject: vi.fn(),
          }}
          project={{
            id: PROJECT,
            teamId: TEAM,
            name: 'Web App',
            slug: 'web-app',
            createdAt: '2026-11-01T00:00:00Z',
            team: { id: TEAM, name: 'Platform' },
          }}
        />,
        { wrapper: i18nWrapper() }
      );
      expect(await screen.findByTestId('findings-panel')).toBeTruthy();
      expect(await screen.findByText('uuid@8.3.2')).toBeTruthy();
      expect(findingsApi.listProjectFindings).toHaveBeenCalledWith(
        TEAM,
        PROJECT,
        expect.anything()
      );
    }
  );
});

describe('FindingsPanel and a reload while more is being read (CRO-1, CRO-3)', () => {
  const removed = (id: string, name: string) =>
    finding({
      id,
      name,
      isMalicious: true,
      resolvedAt: '2026-11-17T00:00:00Z',
    });

  it('drops a page that lands after the first page was read again', async () => {
    let release: (v: unknown) => void = () => {};
    const late = new Promise(resolve => {
      release = resolve;
    });
    const api = makeApi({
      listProjectFindings: vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          data: page([removed('a', 'a')], {
            nextCursor: 'c1',
            truncated: true,
          }),
        })
        .mockReturnValueOnce(late)
        .mockResolvedValue({
          ok: true,
          status: 200,
          data: page([finding({ id: 'z', name: 'z' })]),
        }),
    });
    show(api);
    await screen.findByText('a@8.3.2');
    fireEvent.click(screen.getByText(m.inbox.loadMore));
    fireEvent.click(
      screen.getByRole('button', { name: new RegExp(m.inbox.acknowledge) })
    );
    expect(await screen.findByText('z@8.3.2')).toBeTruthy();
    release({
      ok: true,
      status: 200,
      data: page([finding({ id: 'old', name: 'old' })]),
    });
    await new Promise(r => setTimeout(r, 20));
    expect(screen.queryByText('old@8.3.2')).toBeNull();
  });

  it('does not show a failure of "Load more" under a list read again', async () => {
    const api = makeApi({
      listProjectFindings: vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          data: page([removed('a', 'a')], {
            nextCursor: 'c1',
            truncated: true,
          }),
        })
        .mockResolvedValueOnce({ ok: false, status: 500 })
        .mockResolvedValue({
          ok: true,
          status: 200,
          data: page([finding({ id: 'z', name: 'z' })], {
            nextCursor: 'c2',
            truncated: true,
          }),
        }),
    });
    show(api);
    await screen.findByText('a@8.3.2');
    fireEvent.click(screen.getByText(m.inbox.loadMore));
    expect(await screen.findByText(m.inbox.loadMoreFailed)).toBeTruthy();
    fireEvent.click(
      screen.getByRole('button', { name: new RegExp(m.inbox.acknowledge) })
    );
    expect(await screen.findByText('z@8.3.2')).toBeTruthy();
    expect(screen.queryByText(m.inbox.loadMoreFailed)).toBeNull();
  });
});

describe('InboxList keeps the project link by default (CRO-3)', () => {
  it('shows "Open the project" without projectLinks', async () => {
    const { InboxList } = await import('@/app/dashboard/inbox/InboxList');
    const { buildInbox } = await import('@/app/dashboard/inbox/model');
    render(<InboxList items={buildInbox([finding()], [])} teamId={TEAM} />, {
      wrapper: i18nWrapper(),
    });
    const link = screen.getByRole('link', { name: m.inbox.openProject });
    expect(link.getAttribute('href')).toBe(`/dashboard/projects/${PROJECT}`);
  });
});
