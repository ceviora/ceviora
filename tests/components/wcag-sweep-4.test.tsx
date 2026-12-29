/**
 * The Firefox check and the check of the states that write to the database (2026-12-06, PDA):
 * - F-1: a confirmation dialog puts the first focus on Cancel, not on its own (zero-height) container (WCAG 2.4.3, 2.4.7)
 * - F-2: Escape in a dialog that does not close (an answer is out, or the token that is shown once) keeps the focus where
 *   it was: Headless UI blurs the focused element before it asks the dialog to close (2.4.3)
 * - F-3: below lg, a focused element that ends up under the fixed tab bar or the top bar is scrolled clear of them (2.4.11)
 * - F-5: the "More" sheet puts the first focus on its first item
 * - the GitHub result is told by moving the focus to it (4.1.3); a deleted project is said on the list it leads to;
 *   the result of an invitation shows where the focus is; a skip link passes a long list (project detail, inbox)
 */
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  act,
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
import { connection } from '../helpers/github-fixtures';
import { getMessages } from '@/app/lib/i18n/messages';
import { ConfirmDialog } from '@/app/dashboard/settings/SettingsCard';
import TeamDialogs from '@/app/dashboard/settings/team/TeamDialogs';
import TokensPanel from '@/app/dashboard/projects/TokensPanel';
import SettingsPanel from '@/app/dashboard/projects/SettingsPanel';
import ProjectsView from '@/app/dashboard/projects/ProjectsView';
import ProjectDetailView from '@/app/dashboard/projects/ProjectDetailView';
import InboxView from '@/app/dashboard/inbox/InboxView';
import GithubView, {
  type GithubViewProps,
} from '@/app/dashboard/settings/github/GithubView';
import { InvitationActions } from '@/app/teams/accept-invitation/InvitationActions';
import DashboardLayout from '@/app/dashboard/layout';
import { TeamScreenFrame } from '@/app/dashboard/TeamScreenFrame';
import { SessionsCard } from '@/app/dashboard/settings/SessionsCard';
import { NotificationsCard } from '@/app/dashboard/settings/NotificationsCard';
import { useFocusClearOfBars } from '@/app/lib/a11y/focus-clear-of-bars';
import {
  requestArrivalNotice,
  takeArrivalNotice,
} from '@/app/lib/a11y/busy-action';
import type { InboxData } from '@/app/dashboard/inbox/useInbox';
import type { FindingItem } from '@/app/dashboard/inbox/model';
import type { ProjectSummary, TokenItem } from '@/app/dashboard/projects/model';
import type { MemberItem } from '@/app/dashboard/settings/team/model';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/dashboard',
}));
const auth = {
  user: { name: 'N', email: 'n@example.com', role: 'SUPER_ADMIN' } as {
    name: string;
    email: string;
    role: string;
  } | null,
  loading: false,
  logout: vi.fn(),
};
vi.mock('@/hooks/useAuth', () => ({ useAuth: () => auth }));
vi.mock('@/app/components/notifications/NotificationBell', () => ({
  NotificationBell: () => null,
}));

configure({ asyncUtilTimeout: 3000 });

const ja = getMessages('ja');
const render = (ui: ReactElement) =>
  rtlRender(ui, { wrapper: i18nWrapper('ja') });
const active = () => document.activeElement as HTMLElement | null;
const escape = (el: Element | null = active()) =>
  fireEvent.keyDown(el ?? document.body, { key: 'Escape', code: 'Escape' });

/** matchMedia for jsdom: `narrow` answers the width queries of the layout (below lg) */
function stubMedia(narrow: boolean) {
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      // (only the layout's width queries: anything else, such as Headless UI's `(pointer: coarse)`, is false)
      matches: query.includes('max-width')
        ? narrow
        : query.includes('min-width')
          ? !narrow
          : false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      onchange: null,
      dispatchEvent: vi.fn(),
    }))
  );
}

beforeEach(() => {
  auth.user = { name: 'N', email: 'n@example.com', role: 'SUPER_ADMIN' };
  stubMedia(false);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.location.hash = '';
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => (resolve = res));
  return { promise, resolve };
}

// ---------------------------------------------------------------- F-1
describe('F-1: the confirmation dialog puts the first focus on Cancel', () => {
  it('Cancel has the focus when the dialog opens, not the dialog container', async () => {
    // (mounted closed and opened later, as the settings screens do)
    const dialogFor = (open: boolean) => (
      <ConfirmDialog
        open={open}
        title="T"
        body="B"
        confirmLabel="OK"
        busyLabel="…"
        busy={false}
        onConfirm={vi.fn()}
        onClose={vi.fn()}
        testId="c"
      />
    );
    const r = render(dialogFor(false));
    r.rerender(dialogFor(true));
    const dialog = await screen.findByRole('dialog');
    const cancel = within(dialog).getByRole('button', {
      name: ja.settings.cancel,
    });
    // Headless UI moves the first focus after the dialog's own effects: wait for it, then make sure it stays
    await waitFor(() => expect(active()).toBe(cancel));
    await act(() => new Promise(r => setTimeout(r, 100)));
    expect(active()).toBe(cancel);
    expect(cancel).toHaveAttribute('data-autofocus');
  });
});

// ---------------------------------------------------------------- F-2
describe('F-2: Escape in a dialog that stays open keeps the focus in it', () => {
  const confirm = (busy: boolean, onClose = vi.fn()) => (
    <ConfirmDialog
      open
      title="T"
      body="B"
      confirmLabel="OK"
      busyLabel="BUSY"
      busy={busy}
      onConfirm={vi.fn()}
      onClose={onClose}
      testId="c"
    />
  );

  it('ConfirmDialog while busy: the focus stays on the pressed button and nothing closes', async () => {
    const onClose = vi.fn();
    render(confirm(true, onClose));
    const dialog = await screen.findByRole('dialog');
    const busyButton = within(dialog).getByRole('button', { name: 'BUSY' });
    busyButton.focus();
    escape(busyButton);
    expect(active()).toBe(busyButton);
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('ConfirmDialog when not busy: Escape still closes it', async () => {
    const onClose = vi.fn();
    render(confirm(false, onClose));
    const dialog = await screen.findByRole('dialog');
    const cancel = within(dialog).getByRole('button', {
      name: ja.settings.cancel,
    });
    cancel.focus();
    escape(cancel);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  const member: MemberItem = {
    id: 'm-1',
    userId: 'u-2',
    name: 'Test User',
    email: 't@example.com',
    role: 'MEMBER',
    joinedAt: '2026-11-01T00:00:00Z',
  } as MemberItem;
  const team = (props: {
    busy: boolean;
    error?: string | null;
    type?: 'remove' | 'delete';
    onClose?: () => void;
  }) => (
    <TeamDialogs
      dialog={
        props.type === 'delete'
          ? { type: 'delete' }
          : { type: 'remove', member, self: false }
      }
      teamName="Default Team"
      busy={props.busy}
      error={props.error ?? null}
      onClose={props.onClose ?? vi.fn()}
      onConfirmRemove={vi.fn()}
      onConfirmDelete={vi.fn()}
    />
  );

  it('team: remove while busy keeps the focus on the button; after the failure it is still in the dialog', async () => {
    const onClose = vi.fn();
    const r = render(team({ busy: true, onClose }));
    const dialog = await screen.findByRole('dialog');
    const confirmButton = within(dialog).getByRole('button', {
      name: ja.teamSettings.removeConfirm,
    });
    confirmButton.focus();
    escape(confirmButton);
    expect(active()).toBe(confirmButton);
    expect(onClose).not.toHaveBeenCalled();
    r.rerender(team({ busy: false, error: 'failed', onClose }));
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('failed')
    );
    expect(screen.getByRole('dialog').contains(active())).toBe(true);
  });

  it('team: delete while busy keeps the focus in the dialog (from the name field too)', async () => {
    render(team({ busy: true, type: 'delete' }));
    const dialog = await screen.findByRole('dialog');
    const field = within(dialog).getByRole('textbox');
    field.focus();
    escape(field);
    expect(active()).toBe(field);
  });

  it('team: when not busy, Escape still closes', async () => {
    const onClose = vi.fn();
    render(team({ busy: false, onClose }));
    const dialog = await screen.findByRole('dialog');
    const cancel = within(dialog).getByRole('button', {
      name: ja.teamSettings.cancel,
    });
    cancel.focus();
    escape(cancel);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  const token = (over: Partial<TokenItem> = {}): TokenItem => ({
    id: 't1',
    prefix: 'cvr_abc123',
    name: 'github-actions',
    expiresAt: '2027-01-01T00:00:00Z',
    revokedAt: null,
    lastUsedAt: null,
    createdAt: '2026-10-01T00:00:00Z',
    issuerLeft: false,
    ...over,
  });
  const tokensApi = (over: Record<string, unknown> = {}) => ({
    listTokens: vi.fn().mockResolvedValue({ ok: true, data: [token()] }),
    issueToken: vi.fn().mockResolvedValue({
      ok: true,
      data: { token: token({ id: 't2', name: 'new-token' }), secret: 'SECRET' },
    }),
    revokeToken: vi.fn().mockResolvedValue({ ok: true, data: null }),
    ...over,
  });

  it('the issued token dialog: Escape keeps the focus in it, and the dialog stays', async () => {
    render(
      <TokensPanel
        projectId="p-1"
        api={tokensApi() as never}
        now={new Date('2026-11-12T12:00:00Z')}
      />
    );
    await screen.findByTestId('tokens-list');
    fireEvent.change(screen.getByLabelText('名前'), {
      target: { value: 'new-token' },
    });
    const issue = screen.getByRole('button', { name: /^発行/ });
    issue.focus();
    fireEvent.click(issue);
    const dialog = await screen.findByRole('dialog');
    const secret = within(dialog).getByDisplayValue('SECRET');
    secret.focus();
    escape(secret);
    expect(active()).toBe(secret);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    const copy = within(dialog).getByRole('button', {
      name: new RegExp(ja.projects.copyToken),
    });
    copy.focus();
    escape(copy);
    expect(active()).toBe(copy);
  });

  it('the revoke dialog while busy: Escape keeps the focus on its button', async () => {
    const d = deferred<{ ok: false; status: number }>();
    render(
      <TokensPanel
        projectId="p-1"
        api={
          tokensApi({
            revokeToken: vi.fn().mockReturnValue(d.promise),
          }) as never
        }
        now={new Date('2026-11-12T12:00:00Z')}
      />
    );
    await screen.findByTestId('tokens-list');
    fireEvent.click(
      screen.getByRole('button', { name: 'github-actions を失効' })
    );
    const dialog = await screen.findByRole('dialog');
    const now = () => within(dialog).getByRole('button', { name: /^失効/ });
    now().focus();
    fireEvent.click(now());
    await waitFor(() => expect(now()).toHaveAttribute('aria-disabled', 'true'));
    escape(now());
    expect(active()).toBe(now());
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await act(async () => d.resolve({ ok: false, status: 500 }));
  });
});

// ---------------------------------------------------------------- F-3
describe('F-3: below lg, the focus is scrolled clear of the fixed bars', () => {
  function Bars() {
    useFocusClearOfBars();
    return (
      <>
        <header data-obscures="top">top</header>
        <main>
          <button type="button">target</button>
        </main>
        <nav data-obscures="bottom">
          <a href="#x">tab</a>
        </nav>
      </>
    );
  }
  const rect = (top: number, bottom: number) =>
    ({
      top,
      bottom,
      left: 0,
      right: 100,
      width: 100,
      height: bottom - top,
      x: 0,
      y: top,
      toJSON: () => ({}),
    }) as DOMRect;
  function setup(targetTop: number, targetBottom: number) {
    render(<Bars />);
    const header = document.querySelector('[data-obscures=top]')!;
    const bar = document.querySelector('[data-obscures=bottom]')!;
    const target = screen.getByRole('button', { name: 'target' });
    vi.spyOn(header, 'getBoundingClientRect').mockReturnValue(rect(0, 48));
    vi.spyOn(bar, 'getBoundingClientRect').mockReturnValue(rect(512, 568));
    vi.spyOn(target, 'getBoundingClientRect').mockReturnValue(
      rect(targetTop, targetBottom)
    );
    const scroll = vi.fn();
    target.scrollIntoView = scroll;
    return { target, scroll };
  }
  const frame = () => act(() => new Promise(r => setTimeout(r, 40)));

  it('a control under the tab bar is scrolled into view (nearest)', async () => {
    stubMedia(true);
    const { target, scroll } = setup(490, 526);
    target.focus();
    await frame();
    expect(scroll).toHaveBeenCalledWith({
      block: 'nearest',
      inline: 'nearest',
    });
  });

  it('a control under the top bar is scrolled into view too', async () => {
    stubMedia(true);
    const { target, scroll } = setup(30, 66);
    target.focus();
    await frame();
    expect(scroll).toHaveBeenCalledTimes(1);
  });

  it('a control that is clear of both bars does not move the page', async () => {
    stubMedia(true);
    const { target, scroll } = setup(200, 236);
    target.focus();
    await frame();
    expect(scroll).not.toHaveBeenCalled();
  });

  it('an element taller than the room between the bars does not move the page (it cannot fit)', async () => {
    stubMedia(true);
    const { target, scroll } = setup(100, 600);
    target.focus();
    await frame();
    expect(scroll).not.toHaveBeenCalled();
  });

  it('at lg and up (no tab bar) nothing is done', async () => {
    stubMedia(false);
    const { target, scroll } = setup(490, 526);
    target.focus();
    await frame();
    expect(scroll).not.toHaveBeenCalled();
  });

  it('the bars themselves are left alone', async () => {
    stubMedia(true);
    setup(490, 526);
    const link = screen.getByRole('link', { name: 'tab' });
    const scroll = vi.fn();
    link.scrollIntoView = scroll;
    link.focus();
    await frame();
    expect(scroll).not.toHaveBeenCalled();
  });

  it('the dashboard layout marks its top bar and tab bar', () => {
    render(
      <DashboardLayout>
        <p>body</p>
      </DashboardLayout>
    );
    expect(document.querySelector('header[data-obscures=top]')).not.toBeNull();
    expect(document.querySelector('nav[data-obscures=bottom]')).not.toBeNull();
  });
});

// ---------------------------------------------------------------- F-5
describe('F-5: the "More" sheet puts the first focus on its first item', () => {
  it('the first link has the focus when it opens', async () => {
    stubMedia(true);
    render(
      <DashboardLayout>
        <p>body</p>
      </DashboardLayout>
    );
    fireEvent.click(screen.getByRole('button', { name: ja.common.more }));
    const dialog = await screen.findByRole('dialog');
    const first = within(dialog).getAllByRole('link')[0]!;
    await act(() => new Promise(r => setTimeout(r, 50)));
    expect(active()).toBe(first);
  });
});

// ---------------------------------------------------------------- GitHub (4.1.3)
describe('GitHub: the result of the install takes the focus', () => {
  function props(over: Partial<GithubViewProps> = {}): GithubViewProps {
    return {
      state: 'ready',
      teams: [{ id: 't-1', name: 'Platform' }],
      teamId: 't-1',
      onTeamChange: vi.fn(),
      onRetry: vi.fn(),
      role: 'OWNER',
      connections: [connection()],
      result: null,
      connectedLogin: null,
      onDismissResult: vi.fn(),
      starting: false,
      notConfigured: false,
      startError: null,
      onConnect: vi.fn(),
      busyRepos: new Set(),
      toggleError: null,
      onToggle: vi.fn(),
      refreshing: false,
      onRefresh: vi.fn(),
      onWorkflowScan: vi.fn(),
      busyScans: new Set(),
      scanErrors: new Map(),
      ...over,
    };
  }

  it.each(['connected', 'state-invalid'] as const)(
    '%s: the banner has the focus once the screen is ready (focus on the page before)',
    async code => {
      const r = render(
        <GithubView {...props({ state: 'loading', result: code })} />
      );
      r.rerender(<GithubView {...props({ result: code })} />);
      const banner = screen.getByTestId('install-result');
      await waitFor(() => expect(active()).toBe(banner));
      expect(banner).toHaveAttribute('tabindex', '-1');
    }
  );

  it('does not take the focus from a control the person is on', async () => {
    const r = render(
      <GithubView {...props({ state: 'loading', result: 'connected' })} />
    );
    const outside = document.createElement('button');
    document.body.appendChild(outside);
    outside.focus();
    r.rerender(<GithubView {...props({ result: 'connected' })} />);
    await act(() => new Promise(r => setTimeout(r, 50)));
    expect(active()).toBe(outside);
    outside.remove();
  });

  it('takes it once: the screen read again (another team) does not move it back', async () => {
    const r = render(<GithubView {...props({ result: 'connected' })} />);
    const banner = screen.getByTestId('install-result');
    await waitFor(() => expect(active()).toBe(banner));
    banner.blur();
    r.rerender(
      <GithubView {...props({ state: 'loading', result: 'connected' })} />
    );
    r.rerender(<GithubView {...props({ result: 'connected' })} />);
    await act(() => new Promise(r => setTimeout(r, 50)));
    expect(active()).toBe(document.body);
  });
});

// ---------------------------------------------------------------- project delete
describe('a deleted project is said on the list it leads to', () => {
  const project: ProjectSummary = {
    id: '11111111-1111-4111-8111-111111111111',
    teamId: 'team-1',
    name: 'Web App',
    slug: 'web-app',
    createdAt: '2026-11-01T00:00:00Z',
    team: { id: 'team-1', name: 'Platform' },
  };

  it('after the delete the list shows a status with the name, and it has the focus', async () => {
    const onDeleted = vi.fn();
    render(
      <SettingsPanel
        project={project}
        onDeleted={onDeleted}
        api={{
          deleteProject: vi.fn().mockResolvedValue({ ok: true, data: null }),
        }}
      />
    );
    fireEvent.change(screen.getByRole('textbox'), {
      target: { value: 'Web App' },
    });
    fireEvent.click(
      screen.getByRole('button', { name: ja.projects.deleteButton })
    );
    await waitFor(() => expect(onDeleted).toHaveBeenCalled());
    cleanup();
    render(
      <ProjectsView
        state="loading"
        projects={[]}
        manageableTeams={[]}
        onCreated={vi.fn()}
      />
    );
    const status = await screen.findByText(/Web App/);
    expect(status).toHaveAttribute('role', 'status');
    expect(status).toHaveTextContent(
      ja.projects.deletedNotice.replace('{name}', 'Web App')
    );
    await waitFor(() => expect(active()).toBe(status));
  });

  it('the list says nothing when it was opened in another way', async () => {
    render(
      <ProjectsView
        state="ready"
        projects={[]}
        manageableTeams={[]}
        onCreated={vi.fn()}
      />
    );
    await act(() => new Promise(r => setTimeout(r, 20)));
    for (const s of screen.queryAllByRole('status'))
      expect(s).toHaveTextContent('');
  });

  it('a failed delete leaves nothing for the list', async () => {
    render(
      <SettingsPanel
        project={project}
        onDeleted={vi.fn()}
        api={{
          deleteProject: vi.fn().mockResolvedValue({ ok: false, status: 500 }),
        }}
      />
    );
    fireEvent.change(screen.getByRole('textbox'), {
      target: { value: 'Web App' },
    });
    fireEvent.click(
      screen.getByRole('button', { name: ja.projects.deleteButton })
    );
    await screen.findByRole('alert');
    cleanup();
    render(
      <ProjectsView
        state="ready"
        projects={[]}
        manageableTeams={[]}
        onCreated={vi.fn()}
      />
    );
    await act(() => new Promise(r => setTimeout(r, 20)));
    expect(screen.queryByText(/Web App/)).toBeNull();
  });
});

// ---------------------------------------------------------------- invitation
describe('the result of an invitation', () => {
  it('the result text that takes the focus draws the focus ring (no outline-none)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ teamId: 'team-1' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
      )
    );
    render(<InvitationActions mode="ready" token="tok" teamName="Team Red" />);
    const accept = screen.getByRole('button', { name: ja.invitation.accept });
    accept.focus();
    fireEvent.click(accept);
    const result = await screen.findByRole('status');
    await waitFor(() => expect(active()).toBe(result));
    for (const cls of result.className.split(/\s+/))
      expect(cls).not.toMatch(/(^|:)outline-(none|hidden)$/);
    // The answered state is marked, so the page can hide what it said before the answer
    expect(result.closest('[data-answered]')).not.toBeNull();
  });

  it('the page hides the invitation and its expiry once it is answered, and keeps the language switch in a landmark', () => {
    const src = readFileSync('app/teams/accept-invitation/page.tsx', 'utf8');
    const lead = src.match(/<p className="([^"]*)">\s*\{format\(t\.lead/);
    const expires = src.match(/<p className="([^"]*)">\s*\{format\(t\.expires/);
    expect(lead).not.toBeNull();
    expect(expires).not.toBeNull();
    for (const m of [lead!, expires!])
      expect(m[1]!.split(/\s+/)).toContain(
        'group-has-[[data-answered]]:hidden'
      );
    expect(src).toMatch(
      /<div className="group [^"]*space-y-4[^"]*">\s*<p className="[^"]*group-has/
    );
    expect(src).toMatch(/<header[^>]*>\s*<LanguageSwitch \/>\s*<\/header>/);
  });
});

// ---------------------------------------------------------------- skip links
describe('a skip link passes a long list', () => {
  const project: ProjectSummary = {
    id: '11111111-1111-4111-8111-111111111111',
    teamId: 'team-1',
    name: 'Web App',
    slug: 'web-app',
    createdAt: '2026-11-01T00:00:00Z',
    team: { id: 'team-1', name: 'Platform' },
  };
  const findingsApi = {
    listProjectFindings: vi.fn(() => new Promise<never>(() => {})),
    acknowledgeFinding: vi.fn(),
  };

  it.each([
    ['OWNER', 'tablist'],
    ['MEMBER', 'heading'],
  ] as const)(
    'project detail (%s): a link before the findings goes to the part after them',
    (role, inside) => {
      render(
        <ProjectDetailView
          state="ready"
          project={project}
          role={role}
          onDeleted={vi.fn()}
          findingsApi={findingsApi as never}
          api={{
            listTokens: vi.fn(() => new Promise<never>(() => {})),
            issueToken: vi.fn(),
            revokeToken: vi.fn(),
            deleteProject: vi.fn(),
          }}
        />
      );
      const link = screen.getByRole('link', {
        name:
          role === 'OWNER' ? ja.projects.skipToTabs : ja.projects.skipToSetup,
      });
      const id = link.getAttribute('href')!.slice(1);
      const target = document.getElementById(id)!;
      expect(target).not.toBeNull();
      expect(target).toHaveAttribute('tabindex', '-1');
      expect(within(target).getAllByRole(inside).length).toBeGreaterThan(0);
      // The link comes before the findings section, the target after it
      const findings = document.getElementById('findings')!;
      expect(
        link.compareDocumentPosition(findings) &
          Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy();
      expect(
        findings.compareDocumentPosition(target) &
          Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy();
    }
  );

  const finding = {
    id: 'f1',
    name: 'evil',
    version: '1.0.0',
    isMalicious: true,
    resolvedAt: '2026-11-12T06:00:00Z',
    acknowledgedAt: null,
    detectedAt: '2026-11-10T00:00:00Z',
    project: { id: 'p1', name: 'web' },
    advisory: { id: 'GHSA-x', summary: 's' },
  } as unknown as FindingItem;
  function data(over: Partial<InboxData> = {}): InboxData {
    return {
      state: 'ready',
      teams: [{ id: 't-1', name: 'Platform' }],
      teamId: 't-1',
      selectTeam: vi.fn(),
      retry: vi.fn(),
      findings: [finding],
      incidents: [],
      workflow: [],
      truncated: true,
      nextCursor: 'c1',
      limit: 200,
      findingCounts: { malicious: 1, vulnerable: 0 },
      byProject: null,
      projects: null,
      incidentsTruncated: false,
      incidentsIncludeDone: false,
      workflowStopped: false,
      workflowFailed: false,
      workflowTruncated: false,
      setup: null,
      loadMore: vi.fn(),
      loadingMore: false,
      loadMoreFailed: false,
      acknowledge: vi.fn(),
      acknowledgeFinding: vi.fn(),
      ...over,
    } as InboxData;
  }

  it('inbox: with more pages, a link before the list goes to the part with "Load more"', () => {
    render(
      <InboxView data={data()} showDone={false} onShowDoneChange={vi.fn()} />
    );
    const link = screen.getByRole('link', { name: ja.inbox.skipToLoadMore });
    const target = document.getElementById(
      link.getAttribute('href')!.slice(1)
    )!;
    expect(target).toHaveAttribute('tabindex', '-1');
    expect(within(target).getByTestId('inbox-load-more')).toBeInTheDocument();
    const list = screen.getAllByRole('list')[0]!;
    expect(
      link.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });

  it('inbox: without more pages there is no such link', () => {
    render(
      <InboxView
        data={data({ nextCursor: null, truncated: false })}
        showDone={false}
        onShowDoneChange={vi.fn()}
      />
    );
    expect(
      screen.queryByRole('link', { name: ja.inbox.skipToLoadMore })
    ).toBeNull();
  });
});

// ---------------------------------------------------------------- F-4
describe('F-4: "End all sessions" is there while the list loads, so the Tab order does not change when it arrives', () => {
  const body = {
    sessions: [
      {
        id: '11111111-1111-4111-8111-111111111111',
        isCurrent: true,
        lastActivity: '2026-12-01T10:00:00.000Z',
        createdAt: '2026-11-30T10:00:00.000Z',
        expiresAt: '2026-12-30T10:00:00.000Z',
        ipAddress: null,
        userAgent:
          'Mozilla/5.0 (X11; Linux x86_64; rv:120.0) Gecko/20100101 Firefox/120.0',
      },
      {
        id: '22222222-2222-4222-8222-222222222222',
        isCurrent: false,
        lastActivity: '2026-11-29T10:00:00.000Z',
        createdAt: '2026-11-28T10:00:00.000Z',
        expiresAt: '2026-12-28T10:00:00.000Z',
        ipAddress: null,
        userAgent:
          'Mozilla/5.0 (Windows NT 10.0; Win64) Chrome/120.0 Safari/537.36',
      },
    ],
    total: 2,
  };
  const endAll = () =>
    screen.getByRole('button', { name: ja.settings.sessions.endAll });
  function slowList() {
    const d = deferred<Response>();
    vi.stubGlobal(
      'fetch',
      vi.fn(() => d.promise)
    );
    return () =>
      act(async () =>
        d.resolve(
          new Response(JSON.stringify(body), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        )
      );
  }

  it('while loading: the button is there, aria-disabled (not disabled), and a press does nothing', async () => {
    const arrive = slowList();
    render(<SessionsCard />);
    expect(screen.getByTestId('sessions-loading')).toBeInTheDocument();
    const button = endAll();
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).not.toBeDisabled();
    button.focus();
    fireEvent.click(button);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
    await arrive();
  });

  it('the list arrives: the same button stays (keeps the focus) and now asks', async () => {
    const arrive = slowList();
    render(<SessionsCard />);
    const button = endAll();
    button.focus();
    await arrive();
    await screen.findAllByText(/Firefox/);
    expect(endAll()).toBe(button);
    expect(active()).toBe(button);
    expect(button).not.toHaveAttribute('aria-disabled');
    fireEvent.click(button);
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });
});

// ---------------------------------------------------------------- CRO-1
describe('CRO-1: the first load fails while "End all sessions" has the focus', () => {
  function failingList(answer: () => Response) {
    const d = deferred<Response>();
    vi.stubGlobal(
      'fetch',
      vi.fn(() => d.promise)
    );
    return () => act(async () => d.resolve(answer()));
  }
  const endAll = () =>
    screen.getByRole('button', { name: ja.settings.sessions.endAll });

  it('a 500: the button goes (as before), and the focus moves to Retry, not to the page', async () => {
    const fail = failingList(
      () =>
        new Response('{}', {
          status: 500,
          headers: { 'content-type': 'application/json' },
        })
    );
    render(<SessionsCard />);
    endAll().focus();
    await fail();
    const error = await screen.findByTestId('sessions-load-error');
    expect(
      screen.queryByRole('button', { name: ja.settings.sessions.endAll })
    ).toBeNull();
    await waitFor(() => expect(active()).not.toBe(document.body));
    expect(active()).toBe(within(error).getByRole('button'));
  });

  it('without a Retry button the card heading takes it', async () => {
    const fail = failingList(
      () =>
        new Response('{}', {
          status: 500,
          headers: { 'content-type': 'application/json' },
        })
    );
    render(<SessionsCard />);
    endAll().focus();
    await fail();
    const error = await screen.findByTestId('sessions-load-error');
    await waitFor(() => expect(active()).not.toBe(document.body));
    // the retry button is gone (say, a re-render without it): the next loss of focus goes to the heading
    within(error).getByRole('button').remove();
    (active() as HTMLElement | null)?.blur();
    await waitFor(() =>
      expect(active()).toBe(document.getElementById('sessions-title'))
    );
  });

  it('when the focus was somewhere else, a failure does not move it', async () => {
    const fail = failingList(
      () =>
        new Response('{}', {
          status: 500,
          headers: { 'content-type': 'application/json' },
        })
    );
    render(<SessionsCard />);
    const outside = document.createElement('button');
    document.body.appendChild(outside);
    outside.focus();
    await fail();
    await screen.findByTestId('sessions-load-error');
    await act(() => new Promise(r => setTimeout(r, 50)));
    expect(active()).toBe(outside);
    outside.remove();
  });
});

// ---------------------------------------------------------------- CRO-2 (F-3 and the arrival notice)
describe('CRO-2: each guard of the focus-clear hook and of the arrival notice', () => {
  const rect = (top: number, bottom: number) =>
    ({
      top,
      bottom,
      left: 0,
      right: 100,
      width: 100,
      height: bottom - top,
      x: 0,
      y: top,
      toJSON: () => ({}),
    }) as DOMRect;
  function Hook() {
    useFocusClearOfBars();
    return null;
  }
  function Page({
    hook = true,
    dialog = false,
  }: {
    hook?: boolean;
    dialog?: boolean;
  }) {
    return (
      <>
        {hook && <Hook />}
        <header data-obscures="top">top</header>
        <main>
          <button type="button">target</button>
          {dialog && (
            <div role="dialog" aria-label="d">
              <button type="button">in dialog</button>
            </div>
          )}
        </main>
        <nav data-obscures="bottom">
          <a href="#x">tab</a>
        </nav>
      </>
    );
  }
  /** Bars at 0-48 and 512-568 (unless given), and a scroll spy on `el` */
  function place(
    el: Element,
    top: number,
    bottom: number,
    barBox = rect(512, 568)
  ) {
    vi.spyOn(
      document.querySelector('[data-obscures=top]')!,
      'getBoundingClientRect'
    ).mockReturnValue(rect(0, 48));
    vi.spyOn(
      document.querySelector('[data-obscures=bottom]')!,
      'getBoundingClientRect'
    ).mockReturnValue(barBox);
    vi.spyOn(el, 'getBoundingClientRect').mockReturnValue(rect(top, bottom));
    const scroll = vi.fn();
    (el as HTMLElement).scrollIntoView = scroll;
    return scroll;
  }
  const frame = () => act(() => new Promise(r => setTimeout(r, 40)));

  it('1: an element in a dialog under the tab bar is left alone (the page behind is inert)', async () => {
    stubMedia(true);
    render(<Page dialog />);
    const inDialog = screen.getByRole('button', { name: 'in dialog' });
    const scroll = place(inDialog, 490, 526);
    inDialog.focus();
    await frame();
    expect(scroll).not.toHaveBeenCalled();
  });

  it('2: the focus moved on (to the tab bar) before the frame: the element that lost it is not scrolled', async () => {
    stubMedia(true);
    render(<Page />);
    const target = screen.getByRole('button', { name: 'target' });
    const scroll = place(target, 490, 526);
    target.focus();
    screen.getByRole('link', { name: 'tab' }).focus();
    await frame();
    expect(scroll).not.toHaveBeenCalled();
  });

  it('3: a bar that takes no room (hidden, or empty) does not count', async () => {
    stubMedia(true);
    render(<Page />);
    const target = screen.getByRole('button', { name: 'target' });
    const scroll = place(target, 310, 346, rect(300, 300));
    target.focus();
    await frame();
    expect(scroll).not.toHaveBeenCalled();
  });

  it('4: the frame that was asked for is dropped when the hook goes', async () => {
    stubMedia(true);
    const r = render(<Page />);
    const target = screen.getByRole('button', { name: 'target' });
    const scroll = place(target, 490, 526);
    target.focus();
    r.rerender(<Page hook={false} />);
    await frame();
    expect(active()).toBe(target);
    expect(scroll).not.toHaveBeenCalled();
  });

  it('5: the arrival notice is kept 6 seconds, not longer', () => {
    const now = vi.spyOn(Date, 'now');
    try {
      now.mockReturnValue(1_000_000);
      requestArrivalNotice('kept');
      now.mockReturnValue(1_000_000 + 6000);
      expect(takeArrivalNotice()).toBe('kept');
      expect(takeArrivalNotice()).toBe('');
      now.mockReturnValue(2_000_000);
      requestArrivalNotice('too old');
      now.mockReturnValue(2_000_000 + 6001);
      expect(takeArrivalNotice()).toBe('');
    } finally {
      now.mockRestore();
    }
  });
});

// ---------------------------------------------------------------- CRO-4, CRO-5, CRO-6
const json = (status: number, payload: unknown) =>
  new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
const twoSessions = {
  sessions: [
    {
      id: '11111111-1111-4111-8111-111111111111',
      isCurrent: true,
      lastActivity: '2026-12-01T10:00:00.000Z',
      createdAt: '2026-11-30T10:00:00.000Z',
      expiresAt: '2026-12-30T10:00:00.000Z',
      ipAddress: null,
      userAgent:
        'Mozilla/5.0 (X11; Linux x86_64; rv:120.0) Gecko/20100101 Firefox/120.0',
    },
    {
      id: '22222222-2222-4222-8222-222222222222',
      isCurrent: false,
      lastActivity: '2026-11-29T10:00:00.000Z',
      createdAt: '2026-11-28T10:00:00.000Z',
      expiresAt: '2026-12-28T10:00:00.000Z',
      ipAddress: null,
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64) Chrome/120.0 Safari/537.36',
    },
  ],
  total: 2,
};
/** fetch answers in turn: each item is a Response, or a deferred one the test resolves */
function answers(...list: (Response | Promise<Response>)[]) {
  const queue = [...list];
  vi.stubGlobal(
    'fetch',
    vi.fn(() => {
      const next = queue.shift();
      return next instanceof Promise
        ? next
        : Promise.resolve(next ?? json(500, {}));
    })
  );
}
const settle = () => act(() => new Promise(r => setTimeout(r, 50)));

describe('CRO-4: a failed first load does not move a focus that was not on "End all sessions"', () => {
  it('the focus is on the page (BODY): it stays there', async () => {
    const d = deferred<Response>();
    answers(d.promise);
    render(<SessionsCard />);
    expect(active()).toBe(document.body);
    await act(async () => d.resolve(json(500, {})));
    await screen.findByTestId('sessions-load-error');
    await settle();
    expect(document.activeElement).toBe(document.body);
  });
});

describe('CRO-5: a reload that finds no session takes "End all" away: the focus does not drop to the page', () => {
  it('ready -> reload with 0 sessions while "End all" has the focus: the card heading takes it', async () => {
    const reload = deferred<Response>();
    answers(json(200, twoSessions), json(200, { revoked: 1 }), reload.promise);
    render(<SessionsCard />);
    const other = await screen.findByRole('button', {
      name: /Chrome.*のセッションを終了/,
    });
    fireEvent.click(other);
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(
      within(dialog).getByRole('button', { name: ja.settings.sessions.confirm })
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const endAllButton = screen.getByRole('button', {
      name: ja.settings.sessions.endAll,
    });
    endAllButton.focus();
    await act(async () =>
      reload.resolve(json(200, { sessions: [], total: 0 }))
    );
    await screen.findByTestId('sessions-empty');
    expect(
      screen.queryByRole('button', { name: ja.settings.sessions.endAll })
    ).toBeNull();
    await waitFor(() =>
      expect(active()).toBe(document.getElementById('sessions-title'))
    );
  });
});

describe('CRO-6: Retry of a failed load keeps the focus on the screen', () => {
  // A watch that an earlier test started lives up to 5 s; a press on the page ends it (as a person moving on does)
  beforeEach(() => {
    fireEvent.pointerDown(document);
  });
  const retryIn = (testId: string) =>
    within(screen.getByTestId(testId)).getByRole('button', {
      name: ja.common.retry,
    });

  it('sessions: the focus goes to "End all sessions" (there while loading), and stays after the list came', async () => {
    const second = deferred<Response>();
    answers(json(500, {}), second.promise);
    render(<SessionsCard />);
    await screen.findByTestId('sessions-load-error');
    const retry = retryIn('sessions-load-error');
    retry.focus();
    fireEvent.click(retry);
    const endAllButton = await screen.findByRole('button', {
      name: ja.settings.sessions.endAll,
    });
    await waitFor(() => expect(active()).toBe(endAllButton));
    await act(async () => second.resolve(json(200, twoSessions)));
    await screen.findAllByText(/Firefox/);
    await settle();
    expect(active()).toBe(endAllButton);
  });

  it('notifications: the card heading takes it (the section the box is in)', async () => {
    const second = deferred<Response>();
    answers(json(500, {}), second.promise);
    render(<NotificationsCard />);
    await screen.findByTestId('notify-load-error');
    const retry = retryIn('notify-load-error');
    retry.focus();
    fireEvent.click(retry);
    const heading = document.getElementById('notifications-title')!;
    await waitFor(() => expect(active()).toBe(heading));
    await act(async () => second.resolve(json(200, { preferences: [] })));
    await settle();
    expect(active()).toBe(heading);
  });

  it('tokens: the heading of the token list takes it', async () => {
    const listTokens = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 500 })
      .mockResolvedValue({ ok: true, status: 200, data: [] });
    render(
      <TokensPanel
        projectId="p-1"
        api={{ listTokens, issueToken: vi.fn(), revokeToken: vi.fn() } as never}
        now={new Date('2026-11-12T12:00:00Z')}
      />
    );
    await screen.findByTestId('tokens-error');
    const retry = retryIn('tokens-error');
    const heading = retry.closest('section')!.querySelector<HTMLElement>('h3')!;
    retry.focus();
    fireEvent.click(retry);
    await screen.findByTestId('tokens-empty');
    await settle();
    expect(active()).toBe(heading);
  });

  const frame = (
    state: 'error' | 'loading' | 'ready',
    onRetry: () => void = vi.fn()
  ) => (
    <TeamScreenFrame
      title="Inbox"
      loadingLabel="loading"
      noTeamsText="no teams"
      testId="frame"
      state={state}
      teams={[{ id: 't-1', name: 'Platform' }]}
      teamId="t-1"
      onTeamChange={vi.fn()}
      onRetry={onRetry}
    >
      <button type="button">row</button>
    </TeamScreenFrame>
  );

  it('a team screen (no section around the box: inbox, GitHub, overview): the page heading takes it, also after the data came', async () => {
    const onRetry = vi.fn();
    const r = render(frame('error', onRetry));
    const retry = retryIn('frame-error');
    retry.focus();
    fireEvent.click(retry);
    expect(onRetry).toHaveBeenCalledTimes(1);
    r.rerender(frame('loading', onRetry));
    const heading = screen.getByRole('heading', { level: 1, name: 'Inbox' });
    await waitFor(() => expect(active()).toBe(heading));
    r.rerender(frame('ready', onRetry));
    await settle();
    expect(active()).toBe(heading);
  });

  it('a Retry pressed without the focus on it (a mouse in Safari) does not move the focus', async () => {
    const r = render(frame('error'));
    fireEvent.click(retryIn('frame-error'));
    r.rerender(frame('loading'));
    await settle();
    expect(document.activeElement).toBe(document.body);
  });
});
