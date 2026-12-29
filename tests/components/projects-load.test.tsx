/**
 * The three Projects loaders (the list, one project, the token list) on useLoad: a retry loads again, and a response
 * that arrives after the screen is gone or after the input changed is dropped.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  act,
  cleanup,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
} from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import { projectsApi } from '@/app/dashboard/projects/api';
import ProjectsContent from '@/app/dashboard/projects/ProjectsContent';
import ProjectDetailContent from '@/app/dashboard/projects/[id]/ProjectDetailContent';
import TokensPanel from '@/app/dashboard/projects/TokensPanel';
import type {
  ProjectListItem,
  ProjectSummary,
  TokenItem,
} from '@/app/dashboard/projects/model';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

const render = (ui: React.ReactElement) =>
  rtlRender(ui, { wrapper: i18nWrapper() });

const summary = (id: string, name: string): ProjectSummary => ({
  id,
  teamId: 'team-1',
  name,
  slug: name.toLowerCase(),
  createdAt: '2026-11-01T00:00:00Z',
  team: { id: 'team-1', name: 'Platform' },
});
const listItem = (name: string): ProjectListItem => ({
  ...summary('11111111-1111-4111-8111-111111111111', name),
  role: 'OWNER',
});
const token = (name: string): TokenItem => ({
  id: 't1',
  prefix: 'cvr_abc123',
  name,
  expiresAt: '2027-01-01T00:00:00Z',
  revokedAt: null,
  lastUsedAt: null,
  createdAt: '2026-10-01T00:00:00Z',
  issuerLeft: false,
});

/** Lets a response that was resolved by hand reach (or be dropped by) the screen */
const settle = () =>
  act(async () => {
    await new Promise(r => setTimeout(r, 20));
  });

/** A promise the test settles by hand, to order the responses */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => (resolve = r));
  return { promise, resolve };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('ProjectsContent', () => {
  it('shows the error, then loads again on 再試行', async () => {
    const list = vi
      .spyOn(projectsApi, 'listProjects')
      .mockResolvedValueOnce({ ok: false, status: 500 })
      .mockResolvedValue({ ok: true, status: 200, data: [listItem('Web')] });
    vi.spyOn(projectsApi, 'listTeams').mockResolvedValue({
      ok: true,
      status: 200,
      data: [],
    });
    render(<ProjectsContent />);
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '再試行' }));
    expect(await screen.findByText('Web')).toBeInTheDocument();
    expect(list).toHaveBeenCalledTimes(2);
  });

  it('aborts the request when the screen goes away', () => {
    const never = new Promise<never>(() => {});
    const list = vi.spyOn(projectsApi, 'listProjects').mockReturnValue(never);
    vi.spyOn(projectsApi, 'listTeams').mockReturnValue(never);
    const view = render(<ProjectsContent />);
    const signal = list.mock.calls[0]![0] as AbortSignal;
    expect(signal.aborted).toBe(false);
    view.unmount();
    expect(signal.aborted).toBe(true);
  });
});

describe('ProjectDetailContent', () => {
  const A = '11111111-1111-4111-8111-111111111111';
  const B = '22222222-2222-4222-8222-222222222222';

  it('loads again on 再試行', async () => {
    const get = vi
      .spyOn(projectsApi, 'getProject')
      .mockResolvedValueOnce({ ok: false, status: 500 })
      .mockResolvedValue({
        ok: true,
        status: 200,
        data: { project: summary(A, 'Alpha'), role: 'OWNER' },
      });
    render(<ProjectDetailContent id={A} />);
    expect(await screen.findByTestId('project-error')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '再試行' }));
    expect(
      await screen.findByRole('heading', { name: 'Alpha' })
    ).toBeInTheDocument();
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('drops the response of an earlier id once the id changed', async () => {
    const first =
      deferred<Awaited<ReturnType<typeof projectsApi.getProject>>>();
    vi.spyOn(projectsApi, 'getProject').mockImplementation(id =>
      id === A
        ? first.promise
        : Promise.resolve({
            ok: true,
            status: 200,
            data: { project: summary(B, 'Beta'), role: 'OWNER' },
          })
    );
    const view = render(<ProjectDetailContent id={A} />);
    view.rerender(<ProjectDetailContent id={B} />);
    expect(
      await screen.findByRole('heading', { name: 'Beta' })
    ).toBeInTheDocument();
    first.resolve({
      ok: true,
      status: 200,
      data: { project: summary(A, 'Alpha'), role: 'OWNER' },
    });
    await settle();
    expect(screen.queryByRole('heading', { name: 'Alpha' })).toBeNull();
    expect(screen.getByRole('heading', { name: 'Beta' })).toBeInTheDocument();
  });

  it('aborts the request when the screen goes away', () => {
    const get = vi
      .spyOn(projectsApi, 'getProject')
      .mockReturnValue(new Promise(() => {}));
    const view = render(<ProjectDetailContent id={A} />);
    const signal = get.mock.calls[0]![1] as AbortSignal;
    view.unmount();
    expect(signal.aborted).toBe(true);
  });
});

describe('TokensPanel', () => {
  it('aborts the request when the panel goes away', () => {
    const listTokens = vi.fn().mockReturnValue(new Promise(() => {}));
    const view = render(
      <TokensPanel projectId="p1" api={{ ...projectsApi, listTokens }} />
    );
    const signal = listTokens.mock.calls[0]![1] as AbortSignal;
    view.unmount();
    expect(signal.aborted).toBe(true);
  });

  it('drops the late answer of the earlier project once the project changed', async () => {
    const late = deferred<{ ok: true; status: number; data: TokenItem[] }>();
    const listTokens = vi.fn().mockImplementation((id: string) =>
      id === 'p1'
        ? late.promise
        : Promise.resolve({
            ok: true,
            status: 200,
            data: [token('for-p2')],
          })
    );
    const api = { ...projectsApi, listTokens };
    const view = render(<TokensPanel projectId="p1" api={api} />);
    view.rerender(<TokensPanel projectId="p2" api={api} />);
    expect(await screen.findByText('for-p2')).toBeInTheDocument();
    late.resolve({ ok: true, status: 200, data: [token('for-p1')] });
    await settle();
    expect(screen.queryByText('for-p1')).toBeNull();
    expect(screen.getByText('for-p2')).toBeInTheDocument();
  });

  it('loads the tokens again when the project changes', async () => {
    const listTokens = vi.fn().mockImplementation(async (id: string) => ({
      ok: true,
      status: 200,
      data: [token(`for-${id}`)],
    }));
    const api = { ...projectsApi, listTokens };
    const view = render(<TokensPanel projectId="p1" api={api} />);
    expect(await screen.findByText('for-p1')).toBeInTheDocument();
    view.rerender(<TokensPanel projectId="p2" api={api} />);
    await waitFor(() => expect(screen.getByText('for-p2')).toBeInTheDocument());
  });
});
