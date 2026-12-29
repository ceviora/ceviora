/**
 * The workflow panel of a project the GitHub App feeds (ADR-0028 section 5): a state that is not a complete check is
 * never written as "no problem", the line numbers are said to be able to move after a partial read, the rules only the
 * CLI checks are named, links go only to github.com, and a flag that is off reads "check stopped".
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  render as rtlRender,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { i18nWrapper } from '../helpers/i18n';
import WorkflowPanel from '@/app/dashboard/projects/WorkflowPanel';
import ProjectDetailView from '@/app/dashboard/projects/ProjectDetailView';
import type { WorkflowApi } from '@/app/dashboard/projects/workflow-api';
import {
  githubHref,
  readProjectWorkflow,
  type ProjectWorkflow,
} from '@/app/dashboard/projects/workflow-model';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

const SHA = 'd'.repeat(40);
const finding = (over: Record<string, unknown> = {}) => ({
  id: 'f-1',
  rule: 'unpinned-action',
  title: 'Action is not pinned to a full commit SHA',
  fix: 'Pin the action to the full 40 character commit SHA.',
  severity: 'high',
  path: '.github/workflows/ci.yml',
  job: 'build',
  step: 2,
  line: 14,
  href: `https://github.com/octo-org/app/blob/${SHA}/.github/workflows/ci.yml#L14`,
  openedAt: '2026-11-12T00:00:00.000Z',
  ...over,
});
const workflow = (over: Record<string, unknown> = {}) => ({
  state: 'ok',
  repository: { fullName: 'octo-org/app' },
  installation: 'active',
  lastScanAt: '2026-11-12T01:00:00.000Z',
  lineMayShift: false,
  findings: [],
  truncated: false,
  cliOnly: [
    { id: 'secrets-exposure', title: 'Secrets are passed on too broadly' },
    { id: 'npmrc-token', title: 'npmrc token' },
  ],
  ...over,
});

const render = async (body: unknown) => {
  const getWorkflow = vi.fn().mockImplementation(async () => {
    const data = readProjectWorkflow({ workflow: body });
    return data ? { ok: true, status: 200, data } : { ok: false, status: 200 };
  });
  rtlRender(
    <WorkflowPanel projectId="p-1" api={{ getWorkflow } as WorkflowApi} />,
    {
      wrapper: i18nWrapper(),
    }
  );
  await waitFor(() =>
    expect(screen.queryByTestId('workflow-loading')).toBeNull()
  );
  return getWorkflow;
};

afterEach(cleanup);

describe('WorkflowPanel', () => {
  it('shows the state, every finding with severity, rule, path:line, job, step, the fix and the GitHub link', async () => {
    const getWorkflow = await render(
      workflow({
        findings: [
          finding(),
          finding({
            id: 'f-2',
            severity: 'critical',
            rule: 'pwn-request',
            title: 'Pull request code is checked out',
            fix: null,
            line: null,
            href: null,
            job: null,
            step: null,
          }),
        ],
      })
    );
    expect(getWorkflow).toHaveBeenCalledWith('p-1', expect.anything());
    expect(screen.getByTestId('workflow-status')).toHaveAttribute(
      'data-status',
      'ok'
    );
    const rows = screen.getAllByTestId('workflow-finding');
    expect(rows).toHaveLength(2);
    const first = within(rows[0]!);
    expect(first.getByText('高')).toBeInTheDocument();
    expect(
      first.getByText('Action is not pinned to a full commit SHA')
    ).toBeInTheDocument();
    expect(first.getByText('unpinned-action')).toBeInTheDocument();
    expect(rows[0]!.textContent).toContain('.github/workflows/ci.yml:14');
    expect(rows[0]!.textContent).toContain('job build');
    expect(rows[0]!.textContent).toContain('step 2');
    expect(rows[0]!.textContent).toContain(
      'Pin the action to the full 40 character commit SHA.'
    );
    const link = first.getByRole('link');
    expect(link).toHaveAttribute(
      'href',
      `https://github.com/octo-org/app/blob/${SHA}/.github/workflows/ci.yml#L14`
    );
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    // no link and no fix when the server had none to give
    expect(within(rows[1]!).queryByRole('link')).toBeNull();
    expect(rows[1]!.textContent).not.toContain('How to fix');
  });

  it('names the two rules only the CLI checks', async () => {
    await render(workflow());
    const note = screen.getByTestId('workflow-cli-only').textContent ?? '';
    expect(note).toContain('secrets-exposure');
    expect(note).toContain('npmrc-token');
    expect(note).toContain('ceviora-workflows');
  });

  it.each(['pending', 'partial', 'unsupported', 'error'])(
    'does not call the state %s "no problem" when there are no findings',
    async state => {
      await render(workflow({ state, lineMayShift: state === 'partial' }));
      const none = screen.getByTestId('workflow-none');
      expect(none).toHaveAttribute('data-complete', 'false');
      expect(none.textContent).toContain('問題なしとは言えません');
      expect(screen.getByTestId('workflow-status')).toHaveAttribute(
        'data-status',
        state
      );
    }
  );

  it.each(['ok', 'no-workflows'])(
    'the complete state %s says no findings were found, and still that it is no guarantee',
    async state => {
      await render(workflow({ state }));
      const none = screen.getByTestId('workflow-none');
      expect(none).toHaveAttribute('data-complete', 'true');
      expect(none.textContent).toContain('保証するものではありません');
    }
  );

  it('says the line numbers may have moved after a partial read, and only then', async () => {
    await render(
      workflow({ state: 'partial', lineMayShift: true, findings: [finding()] })
    );
    expect(screen.getByTestId('workflow-shift').textContent).toContain(
      '行番号がずれうる'
    );
    cleanup();
    await render(workflow({ state: 'ok', findings: [finding()] }));
    expect(screen.queryByTestId('workflow-shift')).toBeNull();
  });

  it('says the check is stopped while the flag is off, with no status and no finding', async () => {
    await render({
      ...workflow(),
      state: 'stopped',
      repository: null,
      installation: null,
      lastScanAt: null,
      cliOnly: [],
    });
    expect(screen.getByTestId('workflow-stopped').textContent).toContain(
      '点検を停止中'
    );
    expect(screen.queryByTestId('workflow-status')).toBeNull();
    expect(screen.queryByTestId('workflow-findings')).toBeNull();
    expect(screen.queryByTestId('workflow-none')).toBeNull();
  });

  it('says it is not turned on, with the way to the connection screen', async () => {
    await render(workflow({ state: 'not-enabled' }));
    expect(screen.getByTestId('workflow-not-enabled').textContent).toContain(
      '有効になっていません'
    );
    expect(
      screen.getByRole('link', { name: 'GitHub 連携の画面を開く' })
    ).toHaveAttribute('href', '/dashboard/settings/github');
    expect(screen.queryByTestId('workflow-none')).toBeNull();
  });

  it('says a repository that is switched off is not checked', async () => {
    await render(workflow({ state: 'repository-off' }));
    expect(screen.getByTestId('workflow-repository-off')).toBeInTheDocument();
    expect(screen.queryByTestId('workflow-none')).toBeNull();
  });

  it('says so when the installation was removed or suspended', async () => {
    await render(workflow({ installation: 'removed', findings: [finding()] }));
    expect(screen.getByText(/GitHub 側で削除されたため/)).toBeInTheDocument();
  });

  it('shows a failed read as a failure, not as an empty list', async () => {
    const getWorkflow = vi.fn().mockResolvedValue({ ok: false, status: 500 });
    rtlRender(
      <WorkflowPanel projectId="p-1" api={{ getWorkflow } as WorkflowApi} />,
      { wrapper: i18nWrapper() }
    );
    expect(await screen.findByTestId('workflow-error')).toBeInTheDocument();
    expect(screen.queryByTestId('workflow-none')).toBeNull();
  });

  it('is rendered by the project screen only for a project the GitHub App feeds', async () => {
    const getWorkflow = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      data: readProjectWorkflow({ workflow: workflow() }),
    });
    const project = {
      id: 'p-1',
      teamId: 't',
      name: 'Web',
      slug: 'web',
      createdAt: '2026-11-01T00:00:00Z',
      team: { id: 't', name: 'T' },
    };
    const view = (p: object) => (
      <ProjectDetailView
        state="ready"
        project={p as never}
        role="MEMBER"
        onDeleted={() => {}}
        workflowApi={{ getWorkflow } as WorkflowApi}
      />
    );
    const { rerender } = rtlRender(view(project), { wrapper: i18nWrapper() });
    expect(screen.queryByTestId('workflow-panel')).toBeNull();
    expect(getWorkflow).not.toHaveBeenCalled();
    rerender(
      view({ ...project, githubRepository: { fullName: 'octo-org/app' } })
    );
    expect(await screen.findByTestId('workflow-panel')).toBeInTheDocument();
  });
});

describe('readProjectWorkflow', () => {
  const read = (over: Record<string, unknown> = {}) =>
    readProjectWorkflow({ workflow: workflow(over) });

  it('reads a well-formed answer', () => {
    const w = read({ findings: [finding()] }) as ProjectWorkflow;
    expect(w.state).toBe('ok');
    expect(w.findings[0]!.href).toContain('github.com');
  });

  it('turns a state that is not ours into error, never a complete check', () => {
    for (const bad of ['fine', 'OK', '', 7, null])
      expect(read({ state: bad })!.state).toBe('error');
  });

  it.each([
    ['no workflow', undefined],
    [
      'findings that is not a list',
      { workflow: { ...workflow(), findings: 'x' } },
    ],
    [
      'a finding without a rule',
      { workflow: workflow({ findings: [finding({ rule: undefined })] }) },
    ],
    [
      'a finding with a severity that is not ours',
      { workflow: workflow({ findings: [finding({ severity: 'info' })] }) },
    ],
  ])('treats %s as an error, not a crash and not an empty list', (_n, body) => {
    expect(readProjectWorkflow(body)).toBeUndefined();
  });

  it('drops a link that is not https://github.com (checked again where it is shown)', () => {
    for (const href of [
      'javascript:alert(1)',
      'http://github.com/x',
      'https://evil.example/x',
      'https://github.com.evil.example/x',
      'https://user:pw@github.com/x',
      'https://github.com:444/x',
      '//github.com/x',
      42,
    ])
      expect(githubHref(href)).toBeNull();
    expect(githubHref('https://github.com/o/r/blob/abc/x.yml#L1')).toBe(
      'https://github.com/o/r/blob/abc/x.yml#L1'
    );
    expect(
      read({ findings: [finding({ href: 'javascript:alert(1)' })] })!
        .findings[0]!.href
    ).toBeNull();
  });
});
