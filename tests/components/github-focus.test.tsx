/**
 * The GitHub connection screen keeps the keyboard focus around its requests (WCAG 2.4.3). The buttons that the screen's
 * tests pin as `disabled` while busy (connect, refresh, the list request) stay `disabled`, and the focus comes back to
 * them (or to what replaces them) when the request is over. The repository switch is aria-disabled while its change is
 * out and keeps the focus. The workflow check's buttons are aria-disabled, and the answer that replaces them hands the
 * focus to the heading.
 *
 * jsdom keeps a disabled element as the active element; a browser drops the focus to the page. The tests below take the
 * focus off by hand at that moment (`blur()`), which is what the browser does.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
} from '@testing-library/react';
import { connection, repo } from '../helpers/github-fixtures';
import { i18nWrapper } from '../helpers/i18n';
import GithubView, {
  type GithubViewProps,
} from '@/app/dashboard/settings/github/GithubView';
import ConnectionCard from '@/app/dashboard/settings/github/ConnectionCard';
import type { ConnectionItem } from '@/app/dashboard/settings/github/model';
import github from '@/app/lib/i18n/messages/github';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

afterEach(cleanup);

const g = github.ja;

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
const view = (over: Partial<GithubViewProps> = {}) =>
  rtlRender(<GithubView {...props(over)} />, { wrapper: i18nWrapper() });
const again = (
  r: ReturnType<typeof view>,
  over: Partial<GithubViewProps> = {}
) => r.rerender(<GithubView {...props(over)} />);

describe('connect and refresh', () => {
  it('connect: disabled while starting, and the focus is back on it after a failed start', async () => {
    const r = view();
    const button = screen.getByRole('button', { name: g.connect });
    button.focus();
    again(r, { starting: true });
    expect(button).toBeDisabled();
    button.blur(); // what a browser does with a disabled control that had the focus
    again(r, { startError: 'x' });
    await waitFor(() => expect(document.activeElement).toBe(button));
  });

  it('the "already installed" connect button too', async () => {
    const r = view({ connections: [] });
    const button = screen.getByTestId('connect-authorize');
    button.focus();
    again(r, { connections: [], starting: true });
    button.blur();
    again(r, { connections: [] });
    await waitFor(() => expect(document.activeElement).toBe(button));
  });

  it('refresh (G2): the focus is back on it when the list is in', async () => {
    const r = view();
    const button = screen.getByRole('button', { name: g.refresh });
    button.focus();
    again(r, { refreshing: true });
    expect(button).toBeDisabled();
    button.blur();
    again(r, { refreshing: false });
    await waitFor(() => expect(document.activeElement).toBe(button));
  });

  it('a button that did not have the focus is not given it', async () => {
    const r = view();
    again(r, { refreshing: true });
    again(r, { refreshing: false });
    await new Promise(res => setTimeout(res, 50));
    expect(document.activeElement).toBe(document.body);
  });
});

describe('the repository switch', () => {
  it('keeps the focus while its change is out (aria-disabled, no blur), and after the answer', async () => {
    const r = view();
    const sw = screen.getByRole('switch');
    sw.focus();
    again(r, { busyRepos: new Set(['r-1']) });
    expect(sw).toHaveAttribute('aria-disabled', 'true');
    expect(sw).not.toBeDisabled();
    expect(document.activeElement).toBe(sw);
    again(r);
    expect(sw).not.toHaveAttribute('aria-disabled');
    await new Promise(res => setTimeout(res, 50));
    expect(document.activeElement).toBe(sw);
  });
});

describe('the list request', () => {
  const listRequest = (busy: boolean) => ({
    onRequest: vi.fn(),
    busy,
    message: null,
    requested: false,
  });
  const card = (c: ConnectionItem, busy: boolean) => (
    <ConnectionCard
      connection={c}
      busyRepos={new Set()}
      onToggle={vi.fn()}
      onWorkflowScan={vi.fn()}
      busyScan={false}
      scanError={null}
      listRequest={listRequest(busy)}
    />
  );
  const mount = (c: ConnectionItem, busy = false) =>
    rtlRender(card(c, busy), { wrapper: i18nWrapper() });

  it('a refused request: the focus is back on the (enabled) button', async () => {
    const c = connection();
    const r = mount(c);
    const button = screen.getByRole('button', { name: g.requestList });
    button.focus();
    r.rerender(card(c, true));
    expect(button).toBeDisabled();
    button.blur();
    r.rerender(card(c, false));
    await waitFor(() => expect(document.activeElement).toBe(button));
  });

  it('an accepted request turns the button off for good until the list lands: the focus goes to its hint', async () => {
    const c = connection();
    const r = mount(c);
    const button = screen.getByRole('button', { name: g.requestList });
    button.focus();
    r.rerender(card(c, true));
    button.blur();
    r.rerender(card({ ...c, repositoriesSyncPending: true }, false));
    expect(button).toBeDisabled();
    const hint = screen.getByText(g.requestListHint);
    await waitFor(() => expect(document.activeElement).toBe(hint));
  });
});

describe('the workflow check', () => {
  const scanOff = connection({
    workflowScanAvailable: true,
    workflowScanEnabledAt: null,
    repositories: [repo()],
  });
  const scanOn = {
    ...scanOff,
    workflowScanEnabledAt: '2026-11-12T03:04:00.000Z',
  };
  const card = (c: ConnectionItem, busyScan: boolean, onScan = vi.fn()) => (
    <ConnectionCard
      connection={c}
      busyRepos={new Set()}
      onToggle={vi.fn()}
      onWorkflowScan={onScan}
      busyScan={busyScan}
      scanError={null}
    />
  );
  const heading = () => screen.getByRole('heading', { name: g.workflow.title });

  it('enabling: the question closes onto the button that opened it, which keeps the focus (aria-disabled) while the change is out; the answer hands the focus to the heading', async () => {
    const onScan = vi.fn();
    const r = rtlRender(card(scanOff, false, onScan), {
      wrapper: i18nWrapper(),
    });
    const open = screen.getByRole('button', { name: g.workflow.enable });
    open.focus();
    fireEvent.click(open);
    const confirm = screen.getByRole('button', {
      name: g.workflow.enableConfirm,
    });
    confirm.focus();
    fireEvent.click(confirm);
    expect(onScan).toHaveBeenCalledWith(scanOff, true);
    // the question is gone, and the focus is on the button that opened it
    expect(screen.queryByTestId('workflow-disclosure')).toBeNull();
    expect(document.activeElement).toBe(open);
    r.rerender(card(scanOff, true, onScan));
    expect(open).toHaveAttribute('aria-disabled', 'true');
    expect(open).not.toBeDisabled();
    expect(document.activeElement).toBe(open);
    // a press while it is out does nothing
    fireEvent.click(open);
    expect(screen.queryByTestId('workflow-disclosure')).toBeNull();
    // the answer: the check is on, and "Enable" is replaced by "Disable"
    r.rerender(card(scanOn, false, onScan));
    await waitFor(() => expect(document.activeElement).toBe(heading()));
  });

  it('disabling: the same, and the heading takes the focus when "Enable" replaces "Disable"', async () => {
    const onScan = vi.fn();
    const r = rtlRender(card(scanOn, false, onScan), {
      wrapper: i18nWrapper(),
    });
    const open = screen.getByRole('button', { name: g.workflow.disable });
    open.focus();
    fireEvent.click(open);
    const confirm = screen.getByRole('button', {
      name: g.workflow.disableConfirm,
    });
    confirm.focus();
    fireEvent.click(confirm);
    expect(onScan).toHaveBeenCalledWith(scanOn, false);
    expect(document.activeElement).toBe(open);
    r.rerender(card(scanOn, true, onScan));
    expect(open).toHaveAttribute('aria-disabled', 'true');
    expect(open).not.toBeDisabled();
    r.rerender(card(scanOff, false, onScan));
    await waitFor(() => expect(document.activeElement).toBe(heading()));
  });

  it('the confirm and cancel buttons do nothing while a change is out', () => {
    const onScan = vi.fn();
    const r = rtlRender(card(scanOff, false, onScan), {
      wrapper: i18nWrapper(),
    });
    fireEvent.click(screen.getByRole('button', { name: g.workflow.enable }));
    r.rerender(card(scanOff, true, onScan));
    const confirm = screen.getByRole('button', {
      name: g.workflow.enableConfirm,
    });
    expect(confirm).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(confirm);
    fireEvent.click(screen.getByRole('button', { name: g.workflow.cancel }));
    expect(onScan).not.toHaveBeenCalled();
    expect(screen.getByTestId('workflow-disclosure')).toBeInTheDocument();
  });

  it('a refusal leaves the focus on the button that opened the question', async () => {
    const r = rtlRender(card(scanOff, false), { wrapper: i18nWrapper() });
    const open = screen.getByRole('button', { name: g.workflow.enable });
    open.focus();
    fireEvent.click(open);
    fireEvent.click(
      screen.getByRole('button', { name: g.workflow.enableConfirm })
    );
    r.rerender(card(scanOff, true));
    r.rerender(card(scanOff, false));
    await new Promise(res => setTimeout(res, 50));
    expect(document.activeElement).toBe(open);
  });

  it('Cancel closes the question onto the button that opened it', () => {
    rtlRender(card(scanOn, false), { wrapper: i18nWrapper() });
    const open = screen.getByRole('button', { name: g.workflow.disable });
    fireEvent.click(open);
    const cancel = screen.getByRole('button', { name: g.workflow.cancel });
    cancel.focus();
    fireEvent.click(cancel);
    expect(screen.queryByTestId('workflow-disable-confirm')).toBeNull();
    expect(document.activeElement).toBe(open);
  });

  it('Cancel of the enable question too', () => {
    rtlRender(card(scanOff, false), { wrapper: i18nWrapper() });
    const open = screen.getByRole('button', { name: g.workflow.enable });
    fireEvent.click(open);
    const cancel = screen.getByRole('button', { name: g.workflow.cancel });
    cancel.focus();
    fireEvent.click(cancel);
    expect(screen.queryByTestId('workflow-disclosure')).toBeNull();
    expect(document.activeElement).toBe(open);
  });

  describe('turning it off: the same guards while a change is out', () => {
    const disableOpen = () =>
      screen.getByRole('button', { name: g.workflow.disable });

    it('the Disable button does not open the question while a change is out', () => {
      rtlRender(card(scanOn, true), { wrapper: i18nWrapper() });
      expect(disableOpen()).toHaveAttribute('aria-disabled', 'true');
      fireEvent.click(disableOpen());
      expect(screen.queryByTestId('workflow-disable-confirm')).toBeNull();
    });

    it('the confirm button does nothing while a change is out', () => {
      const onScan = vi.fn();
      const r = rtlRender(card(scanOn, false, onScan), {
        wrapper: i18nWrapper(),
      });
      fireEvent.click(disableOpen());
      r.rerender(card(scanOn, true, onScan));
      const confirm = screen.getByRole('button', {
        name: g.workflow.disableConfirm,
      });
      expect(confirm).toHaveAttribute('aria-disabled', 'true');
      expect(confirm).not.toBeDisabled();
      fireEvent.click(confirm);
      expect(onScan).not.toHaveBeenCalled();
      expect(
        screen.getByTestId('workflow-disable-confirm')
      ).toBeInTheDocument();
    });

    it('Cancel does nothing while a change is out', () => {
      const r = rtlRender(card(scanOn, false), { wrapper: i18nWrapper() });
      fireEvent.click(disableOpen());
      r.rerender(card(scanOn, true));
      fireEvent.click(screen.getByRole('button', { name: g.workflow.cancel }));
      expect(
        screen.getByTestId('workflow-disable-confirm')
      ).toBeInTheDocument();
    });
  });
});
