/**
 * The workflow check on the GitHub connection screen (ADR-0028 sections 5 and 7): the range of what is fetched and
 * kept is shown before the check is turned on (in the words of section 7), only OWNER / ADMIN can turn it on or off, a
 * flag that is off reads "check stopped", the state of each repository's check is never "fine" unless it is a
 * complete one, and the reader of the answer is strict about the new fields.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { connection, ok, repo } from '../helpers/github-fixtures';
import { i18nWrapper } from '../helpers/i18n';
import GithubContent from '@/app/dashboard/settings/github/GithubContent';
import ConnectionCard from '@/app/dashboard/settings/github/ConnectionCard';
import { githubApi, type GithubApi } from '@/app/dashboard/settings/github/api';
import {
  readConnections,
  readWorkflowScanStatus,
  workflowStatusTone,
  type ConnectionItem,
} from '@/app/dashboard/settings/github/model';
import { WorkflowScanStatusSchema } from '@/app/lib/github-app/sync-status';
import github from '@/app/lib/i18n/messages/github';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

afterEach(cleanup);

const scanOff = (over: Partial<ConnectionItem> = {}) =>
  connection({
    workflowScanAvailable: true,
    workflowScanEnabledAt: null,
    ...over,
  });
const scanOn = (over: Partial<ConnectionItem> = {}) =>
  connection({
    workflowScanAvailable: true,
    workflowScanEnabledAt: '2026-11-12T03:04:00.000Z',
    ...over,
  });

const card = (c: ConnectionItem, onWorkflowScan = vi.fn()) => {
  rtlRender(
    <ConnectionCard
      connection={c}
      busyRepos={new Set()}
      onToggle={vi.fn()}
      onWorkflowScan={onWorkflowScan}
    />,
    { wrapper: i18nWrapper() }
  );
  return onWorkflowScan;
};
const section = () => screen.getByTestId('workflow-scan');

describe('the workflow check section of a connection', () => {
  it('shows the range in the words of ADR-0028 section 7 before it is turned on, and turns it on only after a confirmation', () => {
    const on = card(scanOff());
    expect(section()).toHaveAttribute('data-state', 'off');
    expect(screen.queryByTestId('workflow-disclosure')).toBeNull();
    fireEvent.click(
      within(section()).getByRole('button', {
        name: 'workflow の点検を有効にする',
      })
    );
    const text = screen.getByTestId('workflow-disclosure').textContent ?? '';
    expect(text).toContain(
      '読み取りだけ（書き込みの権限なし）。取得するのは、既定の branch の名前と最新の commit の sha、root の tree、lockfile 1 つ、.github の下のファイルの名前の一覧と、その下の workflow と action のファイル、root の action のファイルです。'
    );
    expect(text).toContain('ファイルの原文は保存しません。');
    expect(text).toContain(
      '保存するのは、workflow の点検の指摘（規則・ファイルの path・job の名前・step の番号・行）、固定されていない action の名前と参照（社内の action の名前や、GitHub のアカウント名・branch 名を含むことがあります）、使っていそうな SaaS ベンダーの候補の手がかり（依存の名前・ファイル名・action の名前）、候補を見送った記録です。'
    );
    expect(text).toContain('secrets-exposure と npmrc-token');
    expect(on).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole('button', { name: '範囲を確認して有効にする' })
    );
    expect(on).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'c-1' }),
      true
    );
    expect(screen.queryByTestId('workflow-disclosure')).toBeNull();
  });

  it('can be cancelled without turning anything on', () => {
    const on = card(scanOff());
    fireEvent.click(
      screen.getByRole('button', { name: 'workflow の点検を有効にする' })
    );
    fireEvent.click(screen.getByRole('button', { name: 'やめる' }));
    expect(screen.queryByTestId('workflow-disclosure')).toBeNull();
    expect(on).not.toHaveBeenCalled();
  });

  it('shows when it was turned on and offers to turn it off after a confirmation that says what it deletes', () => {
    const on = card(scanOn());
    expect(section()).toHaveAttribute('data-state', 'on');
    expect(section().textContent).toContain('2026');
    fireEvent.click(
      screen.getByRole('button', { name: 'workflow の点検を無効にする' })
    );
    expect(on).not.toHaveBeenCalled();
    expect(
      screen.getByTestId('workflow-disable-confirm').textContent
    ).toContain('削除し、状態を「未点検」に戻します');
    expect(
      screen.getByTestId('workflow-disable-confirm').textContent
    ).toContain('元に戻せません');
    fireEvent.click(screen.getByRole('button', { name: '削除して無効にする' }));
    expect(on).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'c-1' }),
      false
    );
  });

  it('can cancel turning it off', () => {
    const on = card(scanOn());
    fireEvent.click(
      screen.getByRole('button', { name: 'workflow の点検を無効にする' })
    );
    fireEvent.click(screen.getByRole('button', { name: 'やめる' }));
    expect(screen.queryByTestId('workflow-disable-confirm')).toBeNull();
    expect(on).not.toHaveBeenCalled();
  });

  it('while the flag is off, still offers an owner / admin to turn off a check that is on, and says what was kept', () => {
    const on = card(
      connection({
        workflowScanAvailable: false,
        workflowScanEnabledAt: '2026-11-12T03:04:00.000Z',
      })
    );
    expect(section()).toHaveAttribute('data-state', 'stopped');
    expect(screen.getByTestId('workflow-stored-hint').textContent).toContain(
      '保存した指摘とベンダーの候補の手がかりが残っています'
    );
    fireEvent.click(
      within(section()).getByRole('button', {
        name: 'workflow の点検を無効にする',
      })
    );
    fireEvent.click(screen.getByRole('button', { name: '削除して無効にする' }));
    expect(on).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'c-1' }),
      false
    );
    // never an "enable" while it is stopped
    expect(
      within(section()).queryByRole('button', {
        name: 'workflow の点検を有効にする',
      })
    ).toBeNull();
  });

  it('while the flag is off, a member sees no button, and a connection that never had it on has no stored-values note', () => {
    card(
      connection({
        role: 'MEMBER',
        workflowScanAvailable: false,
        workflowScanEnabledAt: '2026-11-12T03:04:00.000Z',
      })
    );
    expect(within(section()).queryByRole('button')).toBeNull();
    cleanup();
    card(
      connection({ workflowScanAvailable: false, workflowScanEnabledAt: null })
    );
    expect(screen.queryByTestId('workflow-stored-hint')).toBeNull();
    expect(within(section()).queryByRole('button')).toBeNull();
  });

  it('offers no switch to a member or a viewer, and says who can', () => {
    for (const role of ['MEMBER', 'VIEWER'] as const) {
      card(scanOff({ role }));
      expect(within(section()).queryByRole('button')).toBeNull();
      expect(section().textContent).toContain('オーナーまたは管理者');
      cleanup();
      card(scanOn({ role }));
      expect(within(section()).queryByRole('button')).toBeNull();
      cleanup();
    }
  });

  it('says the check is stopped while the flag is off, and offers nothing to turn on', () => {
    card(
      connection({ workflowScanAvailable: false, workflowScanEnabledAt: null })
    );
    expect(section()).toHaveAttribute('data-state', 'stopped');
    expect(section().textContent).toContain('点検を停止中');
    expect(within(section()).queryByRole('button')).toBeNull();
  });

  it('shows nothing for a removed connection', () => {
    card(scanOn({ state: 'removed' }));
    expect(screen.queryByTestId('workflow-scan')).toBeNull();
  });

  it('shows the state of each repository whose check is on, and never "fine" for an incomplete one', () => {
    const states = [
      'pending',
      'ok',
      'no-workflows',
      'partial',
      'unsupported',
      'error',
    ] as const;
    card(
      scanOn({
        repositories: states.map((s, i) =>
          repo({ id: `r-${i}`, fullName: `acme/r${i}`, workflowScanStatus: s })
        ),
      })
    );
    const lines = screen.getAllByTestId('workflow-line');
    expect(
      lines.map(l =>
        within(l).getByTestId('workflow-status').getAttribute('data-status')
      )
    ).toEqual([...states]);
    const text = (s: string) =>
      lines.find(
        l =>
          within(l)
            .getByTestId('workflow-status')
            .getAttribute('data-status') === s
      )!.textContent ?? '';
    expect(text('pending')).toContain('未点検');
    expect(text('pending')).toContain('指摘が無いという意味ではありません');
    expect(text('partial')).toContain('一部だけ点検');
    expect(text('partial')).toContain('問題なしとは言えません');
    expect(text('error')).toContain('取得に失敗');
    expect(text('ok')).toContain('保証するものではありません');
  });

  it('shows no per-repository state while the check is off or stopped, or for a repository that is switched off', () => {
    card(scanOff({ repositories: [repo({ workflowScanStatus: 'ok' })] }));
    expect(screen.queryByTestId('workflow-line')).toBeNull();
    cleanup();
    card(
      connection({
        workflowScanAvailable: false,
        workflowScanEnabledAt: '2026-11-12T00:00:00.000Z',
      })
    );
    expect(screen.queryByTestId('workflow-line')).toBeNull();
    cleanup();
    card(
      scanOn({
        repositories: [repo({ enabled: false, workflowScanStatus: 'ok' })],
      })
    );
    expect(screen.queryByTestId('workflow-line')).toBeNull();
  });
});

describe('GithubContent turning the check on and off', () => {
  const makeApi = (over: Partial<GithubApi> = {}): GithubApi => ({
    listTeams: vi
      .fn()
      .mockResolvedValue(ok([{ id: 't-1', name: 'Platform', role: 'OWNER' }])),
    listConnections: vi.fn().mockResolvedValue(ok([scanOff()])),
    startInstall: vi.fn(),
    setEnabled: vi.fn(),
    setWorkflowScan: vi.fn().mockResolvedValue(ok(null)),
    ...over,
  });
  const turnOn = async () => {
    fireEvent.click(
      await screen.findByRole('button', { name: 'workflow の点検を有効にする' })
    );
    fireEvent.click(
      screen.getByRole('button', { name: '範囲を確認して有効にする' })
    );
  };

  it('calls the API with the installation, then reads the connections again', async () => {
    const api = makeApi();
    rtlRender(<GithubContent api={api} />, { wrapper: i18nWrapper() });
    await turnOn();
    await waitFor(() =>
      expect(api.setWorkflowScan).toHaveBeenCalledWith('c-1', true)
    );
    await waitFor(() => expect(api.listConnections).toHaveBeenCalledTimes(2));
  });

  it.each([
    ['WORKFLOW_SCAN_STOPPED', '点検を止めているため、有効にできません'],
    ['INSTALLATION_REMOVED', 'この接続は削除されているため'],
    [undefined, '有効にできませんでした'],
  ])('explains a refusal (%s)', async (code, message) => {
    const api = makeApi({
      setWorkflowScan: vi
        .fn()
        .mockResolvedValue({ ok: false, status: 409, code }),
    });
    rtlRender(<GithubContent api={api} />, { wrapper: i18nWrapper() });
    await turnOn();
    expect(await screen.findByText(new RegExp(message))).toHaveAttribute(
      'role',
      'alert'
    );
  });

  it('turns it off from the connection that has it on', async () => {
    const api = makeApi({
      listConnections: vi.fn().mockResolvedValue(ok([scanOn()])),
    });
    rtlRender(<GithubContent api={api} />, { wrapper: i18nWrapper() });
    fireEvent.click(
      await screen.findByRole('button', { name: 'workflow の点検を無効にする' })
    );
    fireEvent.click(screen.getByRole('button', { name: '削除して無効にする' }));
    await waitFor(() =>
      expect(api.setWorkflowScan).toHaveBeenCalledWith('c-1', false)
    );
  });
});

describe('githubApi.setWorkflowScan', () => {
  it('PATCHes the installation with { workflowScan } and reads a refusal code', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url: String(url), ...(init ? { init } : {}) });
        return calls.length === 1
          ? new Response(
              JSON.stringify({
                installation: { id: 'c/1', workflowScan: true },
              }),
              { status: 200 }
            )
          : new Response(
              JSON.stringify({ error: 'x', code: 'WORKFLOW_SCAN_STOPPED' }),
              { status: 409 }
            );
      })
    );
    try {
      expect((await githubApi.setWorkflowScan('c/1', true)).ok).toBe(true);
      expect(await githubApi.setWorkflowScan('c-1', true)).toMatchObject({
        ok: false,
        status: 409,
        code: 'WORKFLOW_SCAN_STOPPED',
      });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(calls[0]!.url).toBe('/api/github/installations/c%2F1');
    expect(calls[0]!.init!.method).toBe('PATCH');
    expect(JSON.parse(String(calls[0]!.init!.body))).toEqual({
      workflowScan: true,
    });
  });
});

describe('the reader of the connections', () => {
  const row = (over: Record<string, unknown> = {}) => ({
    ...connection(),
    workflowScanEnabledAt: '2026-11-12T00:00:00.000Z',
    workflowScanAvailable: true,
    repositories: [{ ...repo(), workflowScanStatus: 'partial' }],
    ...over,
  });

  it('reads the new fields, and an answer without them as "off / stopped" (never as on)', () => {
    const [c] = readConnections({ installations: [row()] })!;
    expect(c).toMatchObject({
      workflowScanEnabledAt: '2026-11-12T00:00:00.000Z',
      workflowScanAvailable: true,
    });
    expect(c!.repositories[0]!.workflowScanStatus).toBe('partial');
    const [old] = readConnections({ installations: [connection()] })!;
    expect(old).toMatchObject({
      workflowScanEnabledAt: null,
      workflowScanAvailable: false,
    });
  });

  it('reads a status that is not ours as error', () => {
    for (const bad of ['OK', 'done', undefined, 3]) {
      const [c] = readConnections({
        installations: [
          row({ repositories: [{ ...repo(), workflowScanStatus: bad }] }),
        ],
      })!;
      expect(c!.repositories[0]!.workflowScanStatus).toBe('error');
    }
    expect(readWorkflowScanStatus('no-workflows')).toBe('no-workflows');
  });

  it('only a complete check has the "ok" tone', () => {
    const ok = WorkflowScanStatusSchema.options.filter(
      s => workflowStatusTone(s) === 'ok'
    );
    expect(ok).toEqual(['ok', 'no-workflows']);
    expect(workflowStatusTone('partial')).toBe('warning');
    expect(workflowStatusTone('pending')).toBe('neutral');
  });
});

describe('the wording of the connection (ADR-0028 section 7)', () => {
  const both = [github.ja, github.en];

  it('no longer says only a lockfile is fetched, and names what else is fetched and kept', () => {
    const ja = `${github.ja.accessContents}${github.ja.accessNoRaw}${github.ja.accessStored}`;
    expect(ja).not.toContain(
      'lockfile（pnpm-lock.yaml または package-lock.json）1 つだけ'
    );
    expect(ja).not.toMatch(/lockfile[^。]*1 つだけです/);
    for (const needle of [
      '.github の下のファイルの名前の一覧',
      'workflow と action のファイル',
      'root の action のファイル',
      'ファイルの原文は保存しません',
      'workflow の点検の指摘',
      '社内の action の名前や、GitHub のアカウント名・branch 名を含むことがあります',
      'ベンダーの候補の手がかり',
      '候補を見送った記録',
    ])
      expect(ja).toContain(needle);
    const en = `${github.en.accessContents}${github.en.accessNoRaw}${github.en.accessStored}`;
    for (const needle of [
      '.github',
      'workflow and action files',
      'root action file',
      'No file is stored as it is',
      'findings of the workflow check',
      'internal actions',
      'dismissed',
    ])
      expect(en).toContain(needle);
  });

  it('the disclosure before turning on is the section 7 text in Japanese and says the same in English', () => {
    expect(
      github.ja.workflow.disclosure.startsWith(
        '読み取りだけ（書き込みの権限なし）。取得するのは、'
      )
    ).toBe(true);
    expect(
      github.ja.workflow.disclosure.endsWith('候補を見送った記録です。')
    ).toBe(true);
    expect(github.en.workflow.disclosure).toContain(
      'Read-only (no write permission)'
    );
    for (const m of both) {
      expect(m.workflow.disclosure).toContain('.github');
      expect(m.workflow.cliOnly).toContain('secrets-exposure');
      expect(m.workflow.cliOnly).toContain('npmrc-token');
    }
  });

  it('never says code is not read or that nothing is stored', () => {
    for (const m of both) {
      const all = JSON.stringify(m);
      expect(all).not.toMatch(
        /コードは読まない|何も保存しない|does not read your code|stores nothing/i
      );
    }
  });
});
