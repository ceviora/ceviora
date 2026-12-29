import { test, expect, type Page } from '@playwright/test';

// The GitHub connection screen (ADR-0026 §10, PR-3). The APIs are answered by the test (page.route), so this checks
// the screen and the login's `next`, not GitHub or the database. Screenshots go to test-results/ (git-ignored).

const PAGE = '/dashboard/settings/github';

/**
 * Whether the server under test has the GitHub App web settings. E2E_GITHUB_CONFIGURED ("true" / "false") says so
 * when set; otherwise the server is asked: the start route answers 503 with code NOT_CONFIGURED before it reads the body
 * when the settings are missing, and 404 (the team does not exist) when they are there
 * (app/api/github/install/start/route.ts). Any other answer is an error, not a guess. The question goes through the test's own request context, not through the page's mocked routes.
 */
async function serverHasGithubApp(page: Page): Promise<boolean> {
  const fromEnv = process.env['E2E_GITHUB_CONFIGURED'];
  if (fromEnv === 'true') return true;
  if (fromEnv === 'false') return false;
  const response = await page.request.post('/api/github/install/start', {
    data: { teamId: '00000000-0000-4000-8000-000000000000' },
    failOnStatusCode: false,
  });
  const status = response.status();
  if (status === 503) {
    const body = await response.json().catch(() => null);
    if (body?.code === 'NOT_CONFIGURED') return false;
  } else if (status === 404) {
    return true;
  }
  throw new Error(
    `serverHasGithubApp: unexpected answer ${status} from /api/github/install/start (expected 503 NOT_CONFIGURED or 404)`
  );
}

const repo = (over: Record<string, unknown> = {}) => ({
  id: 'r-1',
  githubRepositoryId: '1',
  fullName: 'acme/web',
  private: true,
  defaultBranch: 'main',
  enabled: true,
  syncStatus: 'ok',
  lastSyncedAt: '2026-11-15T03:04:00.000Z',
  projectId: 'p-1',
  syncPending: false,
  projectDeleted: false,
  ...over,
});

const connection = (repositories: unknown[]) => ({
  id: 'c-1',
  githubInstallationId: '4242',
  teamId: 't-1',
  accountLogin: 'acme',
  accountType: 'Organization',
  repositorySelection: 'selected',
  state: 'active',
  repositoriesSyncPending: false,
  role: 'OWNER',
  repositories,
});

async function mock(
  page: Page,
  installations: unknown[],
  role = 'OWNER',
  start: { status: number; body: unknown } = {
    status: 503,
    body: { error: 'GitHub App is not configured', code: 'NOT_CONFIGURED' },
  }
) {
  await page.route('**/api/teams', route =>
    route.fulfill({
      json: {
        teams: [
          { id: 't-1', name: 'Platform', isActive: true, userRole: role },
        ],
        total: 1,
      },
    })
  );
  await page.route('**/api/github/installations**', route =>
    route.fulfill({ json: { installations } })
  );
  await page.route('**/api/github/install/start', route =>
    route.fulfill({ status: start.status, json: start.body })
  );
}

test.describe('GitHub connection screen', () => {
  // The server decides whether the App is set up (its environment). Run this file against a server without
  // GITHUB_APP_* (the default) and again with E2E_GITHUB_CONFIGURED=true against one that has the web settings.
  const configured = process.env['E2E_GITHUB_CONFIGURED'] === 'true';

  test('opens from the settings and names the team and what is read and kept', async ({
    page,
  }) => {
    await mock(page, []);
    await page.goto('/dashboard/settings');
    await page
      .getByRole('link', {
        name: /^(GitHub 連携|GitHub integration)$/,
      })
      .click();
    await expect(page).toHaveURL(new RegExp(`${PAGE}$`));
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(
      /GitHub 連携|GitHub integration/
    );
    await expect(page.getByTestId('connect-team')).toContainText('Platform');
    await expect(page.getByTestId('access-notice')).toContainText(
      'Contents: read'
    );
  });

  test('says from the start, without a click, when GitHub is not set up here', async ({
    page,
  }) => {
    test.skip(
      await serverHasGithubApp(page),
      'this server has the GitHub App settings'
    );
    await mock(page, []);
    await page.goto(PAGE);
    const connect = page.getByRole('button', {
      name: /GitHub を接続|Connect GitHub/,
    });
    await expect(page.getByTestId('not-configured')).toBeVisible();
    await expect(connect).toBeDisabled();
    // the rest of the screen is not hidden
    await expect(page.getByTestId('access-notice')).toBeVisible();
    await expect(page.getByTestId('connections-empty')).toBeVisible();
    await page.screenshot({
      path: 'test-results/github-connection-not-configured.png',
      fullPage: true,
    });
  });

  test('offers the button when it is set up, and still handles a 503 from the start', async ({
    page,
  }) => {
    test.skip(!configured, 'this server has no GitHub App settings');
    await mock(page, []);
    await page.goto(PAGE);
    const connect = page.getByRole('button', {
      name: /GitHub を接続|Connect GitHub/,
    });
    await expect(connect).toBeEnabled();
    await expect(page.getByTestId('not-configured')).toHaveCount(0);
    await connect.click();
    await expect(page.getByTestId('not-configured')).toBeVisible();
    await expect(connect).toBeDisabled();
  });

  test('opens the team that the callback names, and names the account of its installation', async ({
    page,
  }) => {
    await page.route('**/api/teams', route =>
      route.fulfill({
        json: {
          teams: [
            { id: 't-1', name: 'Platform', isActive: true, userRole: 'OWNER' },
            { id: 't-2', name: 'Data', isActive: true, userRole: 'OWNER' },
          ],
          total: 2,
        },
      })
    );
    await page.route('**/api/github/installations**', route => {
      const team = new URL(route.request().url()).searchParams.get('teamId');
      return route.fulfill({
        json: {
          installations: [
            {
              ...connection([repo()]),
              id: 'c-2',
              teamId: team,
              accountLogin: team === 't-2' ? 'data-org' : 'platform-org',
            },
          ],
        },
      });
    });
    await page.goto(
      `${PAGE}?github_install=connected&team=t-2&installation=c-2`
    );
    await expect(page.getByTestId('install-result')).toContainText('data-org');
    await expect(page.getByTestId('connect-team')).toContainText('Data');
    await expect(page).toHaveURL(new RegExp(`${PAGE}\\?team=t-2$`));
  });

  test('the session-expired result tells the GitHub side is done', async ({
    page,
  }) => {
    await mock(page, []);
    await page.goto(`${PAGE}?github_install=session-expired`);
    await expect(page.getByTestId('install-result')).toContainText(
      /GitHub 側の導入は済んでいます|installation on the GitHub side is done/
    );
  });

  test('shows the install result once and removes it from the address bar', async ({
    page,
  }) => {
    await mock(page, []);
    await page.goto(`${PAGE}?github_install=approval-requested`);
    const banner = page.getByTestId('install-result');
    await expect(banner).toBeVisible();
    await expect(banner).toHaveAttribute('data-code', 'approval-requested');
    await expect(page).toHaveURL(new RegExp(`${PAGE}$`));
    await page.screenshot({
      path: 'test-results/github-connection-result.png',
      fullPage: true,
    });
    // a value that is not a known code shows nothing (nothing from the URL is displayed)
    await page.goto(`${PAGE}?github_install=%3Cimg%20src%3Dx%3E`);
    await expect(page.getByTestId('connect-team')).toBeVisible();
    await expect(page.getByTestId('install-result')).toHaveCount(0);
  });

  test('a sync that is not matched is never shown as fine, and a deleted project cannot be switched on', async ({
    page,
  }) => {
    await mock(page, [
      connection([
        repo({ id: 'r-1', fullName: 'acme/web', syncStatus: 'ok' }),
        repo({ id: 'r-2', fullName: 'acme/api', syncStatus: 'pending' }),
        repo({
          id: 'r-3',
          fullName: 'acme/lib',
          syncStatus: 'error',
          syncPending: true,
        }),
        repo({
          id: 'r-4',
          fullName: 'acme/old',
          enabled: false,
          projectDeleted: true,
          projectId: null,
        }),
      ]),
    ]);
    await page.goto(PAGE);
    const rows = page.getByTestId('repo-row');
    await expect(rows).toHaveCount(4);
    await expect(rows.filter({ hasText: 'acme/api' })).toContainText(
      /未検査|Not checked/
    );
    await expect(rows.filter({ hasText: 'acme/lib' })).toContainText(
      /取得に失敗|Fetch failed/
    );
    await expect(rows.filter({ hasText: 'acme/lib' })).toContainText(
      /同期中|Syncing/
    );
    await expect(rows.filter({ hasText: 'acme/api' })).not.toContainText(
      '問題なし'
    );
    await expect(
      page.getByRole('switch', { name: /acme\/old/ })
    ).toBeDisabled();
    await page.screenshot({
      path: 'test-results/github-connection-list.png',
      fullPage: true,
    });
  });

  test('a viewer sees the connections but cannot connect or switch', async ({
    page,
  }) => {
    await mock(page, [{ ...connection([repo()]), role: 'VIEWER' }], 'VIEWER');
    await page.goto(PAGE);
    await expect(page.getByTestId('connect-viewer')).toBeVisible();
    await expect(
      page.getByRole('button', { name: /GitHub を接続|Connect GitHub/ })
    ).toHaveCount(0);
    await expect(page.getByRole('switch')).toHaveCount(0);
  });

  for (const width of [320, 390, 1280]) {
    test(`reflows at ${width}px: no horizontal scroll, targets are 24px or more, the switch is keyboard-operable`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 800 });
      await mock(page, [
        connection([
          repo({
            id: 'r-1',
            fullName:
              'a-very-long-organization-name/a-very-long-repository-name-that-keeps-going',
          }),
        ]),
      ]);
      await page.goto(PAGE);
      await expect(page.getByTestId('repo-row')).toBeVisible();

      const overflow = await page.evaluate(
        () =>
          document.documentElement.scrollWidth -
          document.documentElement.clientWidth
      );
      expect(overflow).toBeLessThanOrEqual(0);

      // WCAG 2.5.8: every button, switch and link on the screen is at least 24 x 24 CSS px (the one inline link in a
      // sentence is exempt)
      const small = await page
        .locator('main button, main [role="switch"], main a')
        .evaluateAll(els =>
          els
            // the link inside the sentence of the access notice is exempt (the inline exception of 2.5.8)
            .filter(el => !el.closest('[data-testid="access-notice"]'))
            .map(el => {
              const r = el.getBoundingClientRect();
              return {
                text: (el.textContent ?? '').trim().slice(0, 30),
                w: r.width,
                h: r.height,
              };
            })
            .filter(b => b.w > 0 && (b.w < 24 || b.h < 24))
        );
      expect(small).toEqual([]);

      // the switch is reachable and operable from the keyboard, and shows a focus ring
      const sw = page.getByRole('switch');
      await sw.focus();
      await expect(sw).toBeFocused();
      const outline = await sw.evaluate(
        el => getComputedStyle(el).outlineStyle
      );
      expect(outline).not.toBe('none');
      if (width === 390)
        await page.screenshot({
          path: 'test-results/github-connection-390.png',
          fullPage: true,
        });
      if (width === 320)
        await page.screenshot({
          path: 'test-results/github-connection-320.png',
          fullPage: true,
        });
    });
  }

  test('has one main landmark, one h1, and named controls', async ({
    page,
  }) => {
    await mock(page, [connection([repo()])]);
    await page.goto(PAGE);
    await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
    await expect(page.getByRole('main')).toHaveCount(1);
    await expect(page.getByRole('switch')).toHaveAccessibleName(/同期|Sync/);
    const unnamed = await page
      .locator('main button, main a[href]')
      .evaluateAll(
        els =>
          els.filter(
            el =>
              !(el.textContent ?? '').trim() &&
              !el.getAttribute('aria-label') &&
              !el.getAttribute('aria-labelledby')
          ).length
      );
    expect(unnamed).toBe(0);
  });
});

test.describe('the way in from the projects screen', () => {
  // Read per request on the server: with the App settings the empty list offers "Connect GitHub" first, without
  // them it does not (the server is asked, see serverHasGithubApp)
  test('an empty list offers "Connect GitHub" only on a server with the App settings', async ({
    page,
  }) => {
    const configured = await serverHasGithubApp(page);
    await page.route('**/api/supply-chain/projects', route =>
      route.fulfill({ json: { projects: [] } })
    );
    await page.route('**/api/teams', route =>
      route.fulfill({
        json: {
          teams: [
            { id: 't-1', name: 'Platform', isActive: true, userRole: 'OWNER' },
          ],
          total: 1,
        },
      })
    );
    await page.goto('/dashboard/projects');
    await expect(page.getByTestId('projects-empty')).toBeVisible();
    const link = page.getByRole('link', {
      name: /GitHub を接続する|Connect GitHub/,
    });
    if (configured) {
      await expect(link).toHaveAttribute(
        'href',
        '/dashboard/settings/github?team=t-1'
      );
      await page.screenshot({
        path: 'test-results/github-connection-projects-empty.png',
        fullPage: true,
      });
    } else {
      await expect(link).toHaveCount(0);
    }
  });
});

test.describe('login next', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test('the dashboard gate sends a signed-out visitor to /login with next', async ({
    page,
  }) => {
    await page.goto(PAGE);
    await expect(page).toHaveURL(
      /\/login\?next=%2Fdashboard%2Fsettings%2Fgithub$/
    );
  });
});

// The English screen (the default language since 2026-11-22): an unchecked repo is never shown as matched or as fine
// (ADR-0026 section 7). The test above checks the Japanese wording of the same rule.
test.describe('GitHub connection screen in English', () => {
  test('an unchecked repo is not shown as matched or as no problem', async ({
    page,
    context,
    baseURL,
  }) => {
    await context.addCookies([
      { name: 'ceviora_locale', value: 'en', url: baseURL! },
    ]);
    await mock(page, [
      connection([
        repo({ id: 'r-1', fullName: 'acme/web', syncStatus: 'ok' }),
        repo({ id: 'r-2', fullName: 'acme/api', syncStatus: 'pending' }),
      ]),
    ]);
    await page.goto(PAGE);
    const rows = page.getByTestId('repo-row');
    await expect(rows).toHaveCount(2);
    const unchecked = rows.filter({ hasText: 'acme/api' });
    await expect(unchecked.getByTestId('sync-status')).toHaveText(
      'Not checked'
    );
    // case-sensitive: the hint of an unchecked repo says "Nothing has been matched."
    await expect(unchecked).not.toContainText('Matched');
    await expect(unchecked).not.toContainText(/no problem/i);
    await expect(
      rows.filter({ hasText: 'acme/web' }).getByTestId('sync-status')
    ).toHaveText('Matched');
  });
});
