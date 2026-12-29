import { test, expect, type Page } from '@playwright/test';

// These checks pin the Japanese wording of the screens; the screens start in English (User 2026-11-22), so choose Japanese.
test.beforeEach(async ({ context, baseURL }) => {
  await context.addCookies([
    { name: 'ceviora_locale', value: 'ja', url: baseURL! },
  ]);
});

// The workflow check of the GitHub App, stage 2 (ADR-0028 section 5, PR-3): the connection screen's "turn on" with the
// range shown first, the project screen's state and findings, the inbox item, and the vendor candidates. The APIs are
// answered by the test (page.route), so this checks the screens, not GitHub, the worker or the database.
// Screenshots go to test-results/ (git-ignored).

const SHA = 'a'.repeat(40);

const team = (role = 'OWNER') => ({
  teams: [{ id: 't-1', name: 'Platform', isActive: true, userRole: role }],
  total: 1,
});

async function mockTeams(page: Page, role = 'OWNER') {
  await page.route('**/api/teams', route =>
    route.fulfill({ json: team(role) })
  );
}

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
  href: `https://github.com/acme/web/blob/${SHA}/.github/workflows/ci.yml#L14`,
  openedAt: '2026-11-12T00:00:00.000Z',
  ...over,
});

test.describe('workflow check: connection screen', () => {
  const connection = (over: Record<string, unknown> = {}) => ({
    id: 'c-1',
    githubInstallationId: '4242',
    teamId: 't-1',
    accountLogin: 'acme',
    accountType: 'Organization',
    repositorySelection: 'selected',
    state: 'active',
    repositoriesSyncPending: false,
    role: 'OWNER',
    workflowScanAvailable: true,
    workflowScanEnabledAt: null,
    repositories: [],
    ...over,
  });

  test('shows the range before turning on, and turns on only after the confirmation', async ({
    page,
  }) => {
    await mockTeams(page);
    await page.route('**/api/github/installations**', async route => {
      if (route.request().method() === 'PATCH') {
        expect(route.request().postDataJSON()).toEqual({ workflowScan: true });
        return route.fulfill({
          json: { installation: { id: 'c-1', workflowScan: true } },
        });
      }
      return route.fulfill({ json: { installations: [connection()] } });
    });
    await page.goto('/dashboard/settings/github');
    const section = page.getByTestId('workflow-scan');
    await expect(section).toHaveAttribute('data-state', 'off');
    await section
      .getByRole('button', { name: 'workflow の点検を有効にする' })
      .click();
    const disclosure = page.getByTestId('workflow-disclosure');
    await expect(disclosure).toContainText(
      '読み取りだけ（書き込みの権限なし）'
    );
    await expect(disclosure).toContainText('root の action のファイル');
    await expect(disclosure).toContainText('候補を見送った記録');
    await page.screenshot({
      path: 'test-results/github-workflow-disclosure.png',
      fullPage: true,
    });
    const patch = page.waitForRequest(
      r =>
        r.method() === 'PATCH' &&
        r.url().includes('/api/github/installations/c-1')
    );
    await page
      .getByRole('button', { name: '範囲を確認して有効にする' })
      .click();
    await patch;
  });

  test('says the check is stopped while the flag is off', async ({ page }) => {
    await mockTeams(page);
    await page.route('**/api/github/installations**', route =>
      route.fulfill({
        json: { installations: [connection({ workflowScanAvailable: false })] },
      })
    );
    await page.goto('/dashboard/settings/github');
    await expect(page.getByTestId('workflow-scan')).toContainText(
      '点検を停止中'
    );
    await expect(
      page.getByTestId('workflow-scan').getByRole('button')
    ).toHaveCount(0);
  });
});

test.describe('workflow check: project screen', () => {
  const project = {
    id: '11111111-1111-4111-8111-111111111111',
    teamId: 't-1',
    name: 'Web App',
    slug: 'web-app',
    createdAt: '2026-11-01T00:00:00Z',
    team: { id: 't-1', name: 'Platform' },
    githubRepository: { fullName: 'acme/web' },
  };
  const workflow = (over: Record<string, unknown> = {}) => ({
    state: 'ok',
    repository: { fullName: 'acme/web' },
    installation: 'active',
    lastScanAt: '2026-11-12T01:00:00.000Z',
    lineMayShift: false,
    findings: [finding()],
    truncated: false,
    cliOnly: [
      { id: 'secrets-exposure', title: 'Secrets are passed on too broadly' },
      { id: 'npmrc-token', title: 'npmrc token' },
    ],
    ...over,
  });

  async function open(page: Page, body: unknown) {
    await mockTeams(page);
    await page.route(`**/api/supply-chain/projects/${project.id}`, route =>
      route.fulfill({ json: { project, role: 'OWNER' } })
    );
    await page.route(
      `**/api/supply-chain/projects/${project.id}/workflow`,
      route => route.fulfill({ json: { workflow: body } })
    );
    await page.route(
      `**/api/supply-chain/projects/${project.id}/tokens`,
      route => route.fulfill({ json: { tokens: [] } })
    );
    await page.goto(`/dashboard/projects/${project.id}`);
  }

  test('lists the findings with the GitHub link and the fix, and names the CLI-only rules', async ({
    page,
  }) => {
    await open(page, workflow());
    await expect(page.getByTestId('workflow-status')).toHaveAttribute(
      'data-status',
      'ok'
    );
    const row = page.getByTestId('workflow-finding');
    await expect(row).toContainText('.github/workflows/ci.yml:14');
    await expect(row).toContainText(
      'Pin the action to the full 40 character commit SHA.'
    );
    await expect(row.getByRole('link')).toHaveAttribute(
      'href',
      new RegExp(`^https://github\\.com/acme/web/blob/${SHA}/`)
    );
    await expect(page.getByTestId('workflow-cli-only')).toContainText(
      'ceviora-workflows'
    );
    await page.screenshot({
      path: 'test-results/github-workflow-project.png',
      fullPage: true,
    });
  });

  test('does not call a partial or pending check "no problem", and warns that lines may have moved', async ({
    page,
  }) => {
    await open(
      page,
      workflow({ state: 'partial', lineMayShift: true, findings: [] })
    );
    await expect(page.getByTestId('workflow-none')).toHaveAttribute(
      'data-complete',
      'false'
    );
    await expect(page.getByTestId('workflow-none')).toContainText(
      '問題なしとは言えません'
    );
    await expect(page.getByTestId('workflow-shift')).toContainText(
      '行番号がずれうる'
    );
  });

  test('says the check is stopped while the flag is off', async ({ page }) => {
    await open(page, {
      ...workflow(),
      state: 'stopped',
      repository: null,
      installation: null,
      lastScanAt: null,
      findings: [],
      cliOnly: [],
    });
    await expect(page.getByTestId('workflow-stopped')).toContainText(
      '点検を停止中'
    );
    await expect(page.getByTestId('workflow-finding')).toHaveCount(0);
  });
});

test.describe('workflow check: inbox', () => {
  test('lists a high / critical workflow finding after the dependency findings, with the link to GitHub', async ({
    page,
  }) => {
    await mockTeams(page);
    await page.route('**/api/teams/t-1/findings**', route =>
      route.fulfill({
        json: {
          findings: [],
          truncated: false,
          nextCursor: null,
          limit: 200,
          counts: { malicious: 0, vulnerable: 0 },
        },
      })
    );
    await page.route('**/api/teams/t-1/vendor-incidents**', route =>
      route.fulfill({ json: { incidents: [], truncated: false } })
    );
    await page.route('**/api/teams/t-1/workflow-findings', route =>
      route.fulfill({
        json: {
          enabled: true,
          truncated: false,
          findings: [
            {
              ...finding({
                severity: 'critical',
                rule: 'pwn-request',
                title:
                  'Pull request code is checked out in a privileged workflow',
              }),
              project: { id: 'p-1', name: 'Web App', slug: 'web-app' },
              repository: 'acme/web',
              lineMayShift: false,
            },
          ],
        },
      })
    );
    await page.goto('/dashboard/inbox');
    const item = page.getByTestId('inbox-item');
    await expect(item).toHaveAttribute('data-kind', 'workflow');
    await expect(item).toContainText(
      'Pull request code is checked out in a privileged workflow'
    );
    await expect(item).toContainText('重大');
    await expect(
      item.getByRole('link', { name: /GitHub でその行を開く/ })
    ).toHaveAttribute('href', /^https:\/\/github\.com\/acme\/web\/blob\//);
    await page.screenshot({
      path: 'test-results/github-workflow-inbox.png',
      fullPage: true,
    });
  });
});

test.describe('workflow check: vendor candidates', () => {
  const candidate = {
    vendor: { id: 'v-1', slug: 'stripe', displayName: 'Stripe' },
    weak: false,
    evidenceChangedAt: '2026-11-12T00:00:00.000Z',
    repositories: [
      {
        fullName: 'acme/web',
        evidence: [{ kind: 'dependency', value: 'stripe' }],
      },
    ],
  };

  test('shows the clues, adds through the inventory API and dismisses with the time that was shown', async ({
    page,
  }) => {
    await mockTeams(page);
    await page.route('**/api/vendors', route =>
      route.fulfill({ json: { vendors: [] } })
    );
    await page.route('**/api/teams/t-1/vendors', route =>
      route.request().method() === 'POST'
        ? route.fulfill({ status: 201, json: { added: true } })
        : route.fulfill({ json: { role: 'OWNER', vendors: [] } })
    );
    await page.route('**/api/teams/t-1/vendor-incidents', route =>
      route.fulfill({ json: { incidents: [] } })
    );
    await page.route('**/api/teams/t-1/vendor-candidates', route =>
      route.request().method() === 'POST'
        ? route.fulfill({ json: { dismissed: true } })
        : route.fulfill({
            json: { enabled: true, role: 'OWNER', candidates: [candidate] },
          })
    );
    await page.goto('/dashboard/vendors');
    const card = page.getByTestId('candidate');
    await expect(card).toContainText('acme/web');
    await expect(card).toContainText('依存: stripe');
    await page.screenshot({
      path: 'test-results/github-workflow-candidates.png',
      fullPage: true,
    });
    const dismiss = page.waitForRequest(
      r => r.method() === 'POST' && r.url().endsWith('/vendor-candidates')
    );
    await card.getByRole('button', { name: /^見送る/ }).click();
    expect((await dismiss).postDataJSON()).toEqual({
      vendorId: 'v-1',
      seenEvidenceAt: '2026-11-12T00:00:00.000Z',
    });
  });
});
