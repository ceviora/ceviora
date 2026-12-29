import { test, expect, type Page } from '@playwright/test';

// These checks pin the Japanese wording of the screens; the screens start in English (User 2026-11-22), so choose Japanese.
test.beforeEach(async ({ context, baseURL }) => {
  await context.addCookies([
    { name: 'ceviora_locale', value: 'ja', url: baseURL! },
  ]);
});

// The findings section of the project screen (ADR-0023, 2026-11-18): the project's findings are listed with the same
// cards as the inbox, without "Open the project" (it would lead to the same page), and an empty or failed read is never
// written as "no problem". The APIs are answered by the test (page.route). Screenshots go to test-results/.

const project = {
  id: '22222222-2222-4222-8222-222222222222',
  teamId: '33333333-3333-4333-8333-333333333333',
  name: 'Web App',
  slug: 'web-app',
  createdAt: '2026-11-01T00:00:00Z',
  team: { id: '33333333-3333-4333-8333-333333333333', name: 'Platform' },
};

const finding = {
  id: 'f-1',
  ecosystem: 'npm',
  name: 'uuid',
  version: '8.3.2',
  isMalicious: false,
  openedAt: '2026-11-16T05:48:00.000Z',
  firstSeenAt: '2026-11-16T05:48:00.000Z',
  resolvedAt: null,
  acknowledgedAt: null,
  project: { id: project.id, name: project.name, slug: project.slug },
  advisory: {
    id: 'GHSA-w5hq-g745-h8pq',
    summary: 'uuid: Missing buffer bounds check',
    withdrawn: false,
  },
};

const page1 = (findings: unknown[]) => ({
  findings,
  truncated: false,
  nextCursor: null,
  limit: 200,
  counts: { malicious: 0, vulnerable: findings.length },
});

async function open(
  page: Page,
  findings: (route: Parameters<Parameters<Page['route']>[1]>[0]) => unknown,
  role = 'MEMBER'
) {
  await page.route(`**/api/supply-chain/projects/${project.id}`, route =>
    route.fulfill({ json: { project, role } })
  );
  await page.route(`**/api/teams/${project.team.id}/findings**`, route =>
    findings(route)
  );
  await page.goto(`/dashboard/projects/${project.id}`);
}

test.describe('project screen: findings', () => {
  test('lists the project findings without a link back to the project', async ({
    page,
  }) => {
    let requested = '';
    await open(page, route => {
      requested = route.request().url();
      return route.fulfill({ json: page1([finding]) });
    });
    const panel = page.getByTestId('findings-panel');
    await expect(panel.getByTestId('inbox-item')).toHaveCount(1);
    await expect(panel).toContainText('uuid@8.3.2');
    await expect(panel).toContainText('GHSA-w5hq-g745-h8pq');
    await expect(
      panel.getByRole('link', { name: 'プロジェクトを開く' })
    ).toHaveCount(0);
    expect(new URL(requested).searchParams.get('projectId')).toBe(project.id);
    await page.screenshot({
      path: 'test-results/project-findings.png',
      fullPage: true,
    });
  });

  test('says nothing is recorded when empty, and a failure as a failure', async ({
    page,
  }) => {
    await open(page, route => route.fulfill({ json: page1([]) }));
    await expect(page.getByTestId('findings-empty')).toBeVisible();

    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await open(page, route => route.fulfill({ status: 500, json: {} }));
    await expect(page.getByTestId('findings-error')).toBeVisible();
    await expect(page.getByTestId('findings-empty')).toHaveCount(0);
  });
});
