import { test, expect } from '@playwright/test';

// The overview's per-project table (2026-12-03): one row per project with its counts and the next step, linked to the
// place where that step is done. The team APIs are answered by the test (page.route). Screenshots go to test-results/.

// A wide desktop: the screen must start next to the sidebar and use the width, not float in the middle
test.use({ viewport: { width: 1680, height: 1000 } });

test.beforeEach(async ({ context, baseURL }) => {
  await context.addCookies([
    { name: 'ceviora_locale', value: 'ja', url: baseURL! },
  ]);
});

const teamId = '33333333-3333-4333-8333-333333333333';
const projects = [
  { id: '22222222-2222-4222-8222-000000000001', name: 'Web App' },
  { id: '22222222-2222-4222-8222-000000000002', name: 'API Gateway' },
  { id: '22222222-2222-4222-8222-000000000003', name: 'Admin Console' },
  { id: '22222222-2222-4222-8222-000000000004', name: 'Docs Site' },
];

const finding = (
  n: number,
  project: (typeof projects)[number],
  isMalicious: boolean
) => ({
  id: `f-${n}`,
  ecosystem: 'npm',
  name: isMalicious ? '@ctrl/tinycolor' : 'uuid',
  version: isMalicious ? '4.1.1' : '8.3.2',
  isMalicious,
  openedAt: `2026-12-0${(n % 3) + 1}T05:48:00.000Z`,
  firstSeenAt: '2026-12-01T05:48:00.000Z',
  resolvedAt: null,
  acknowledgedAt: null,
  project: { id: project.id, name: project.name, slug: `p-${n}` },
  advisory: {
    id: isMalicious ? 'MAL-2025-47003' : 'GHSA-w5hq-g745-h8pq',
    summary: isMalicious ? 'Malicious code in @ctrl/tinycolor' : 'uuid bounds',
    withdrawn: false,
  },
});

const vendor = {
  id: 'v-1',
  slug: 'circleci',
  displayName: 'CircleCI',
  aliases: [],
  domains: ['circleci.com'],
  revokePlaybook: [],
};

test('overview: per-project counts and next steps', async ({ page }) => {
  await page.route('**/api/teams', route =>
    route.fulfill({
      json: {
        teams: [
          { id: teamId, name: 'Platform', isActive: true, userRole: 'OWNER' },
        ],
      },
    })
  );
  await page.route(`**/api/teams/${teamId}/findings**`, route =>
    route.fulfill({
      json: {
        findings: [
          finding(1, projects[0]!, true),
          finding(2, projects[0]!, false),
          finding(3, projects[1]!, false),
          finding(4, projects[1]!, false),
          finding(5, projects[1]!, false),
        ],
        truncated: false,
        nextCursor: null,
        limit: 200,
        counts: { malicious: 1, vulnerable: 4 },
        byProject: [
          { projectId: projects[0]!.id, malicious: 1, vulnerable: 1 },
          { projectId: projects[1]!.id, malicious: 0, vulnerable: 3 },
        ],
      },
    })
  );
  await page.route(`**/api/teams/${teamId}/vendor-incidents**`, route =>
    route.fulfill({
      json: {
        truncated: false,
        incidents: [
          {
            id: 'i-1',
            title: 'CircleCI security incident',
            sourceUrl: 'https://circleci.com/blog/',
            publishedAt: '2026-12-02T00:00:00.000Z',
            confidence: 'confirmed',
            vendor,
            notice: { id: 'n-1', notifiedAt: null, acknowledgedAt: null },
          },
        ],
      },
    })
  );
  await page.route(`**/api/teams/${teamId}/workflow-findings**`, route =>
    route.fulfill({
      json: { enabled: true, stopped: false, findings: [], truncated: false },
    })
  );
  await page.route(`**/api/teams/${teamId}/vendors**`, route =>
    route.fulfill({ json: { vendors: [{ vendor, addedAt: '2026-11-01' }] } })
  );
  await page.route('**/api/supply-chain/projects', route =>
    route.fulfill({
      json: { projects: projects.map(p => ({ ...p, teamId, slug: p.id })) },
    })
  );

  await page.goto(`/dashboard?team=${teamId}`);
  const table = page.getByTestId('project-overview-table');
  await expect(table).toBeVisible();
  const rows = page.getByTestId('project-overview-row');
  await expect(rows).toHaveCount(4);
  await expect(rows.first()).toContainText('Web App');
  await page.screenshot({
    path: 'test-results/overview-projects.png',
    fullPage: true,
  });

  // The next step opens the panel where it is done, and the panel is brought into view (the anchor is rendered after
  // the project is read, so the browser's own scroll to the hash is not enough)
  const projectId = projects[0]!.id;
  await page.route(`**/api/supply-chain/projects/${projectId}`, route =>
    route.fulfill({
      json: {
        project: {
          ...projects[0],
          teamId,
          slug: 'web-app',
          createdAt: '2026-11-01T00:00:00Z',
          team: { id: teamId, name: 'Platform' },
        },
        role: 'OWNER',
      },
    })
  );
  await rows
    .first()
    .getByRole('link', {
      name: 'シークレットを失効させ、侵害されたバージョンを外す',
    })
    .click();
  await expect(page).toHaveURL(
    new RegExp(`/dashboard/projects/${projectId}#findings$`)
  );
  await expect(page.getByTestId('findings-panel')).toBeInViewport();
});
