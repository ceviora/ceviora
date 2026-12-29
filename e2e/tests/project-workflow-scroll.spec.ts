import { test, expect, type Page } from '@playwright/test';

// /dashboard/projects/<id>#workflow is scrolled to once, when the project is shown.
// The findings panel above it grows later (its list arrives after the project), which can push the workflow panel out
// of the viewport. Chromium only (the only browser installed here). The APIs are answered by the test (page.route):
// the findings arrive 300 ms late, 20 of them. The second case turns scroll anchoring off, so it shows what happens
// without the browser's help (Safari / older engines); the first is the default.

test.skip(({ browserName }) => browserName !== 'chromium', 'chromium only');

test.beforeEach(async ({ context, baseURL }) => {
  await context.addCookies([
    { name: 'ceviora_locale', value: 'ja', url: baseURL! },
  ]);
});

const project = {
  id: '44444444-4444-4444-8444-444444444444',
  teamId: 't-1',
  name: 'Web App',
  slug: 'web-app',
  createdAt: '2026-11-01T00:00:00Z',
  team: { id: 't-1', name: 'Platform' },
  githubRepository: { fullName: 'acme/web' },
};

const finding = (n: number) => ({
  id: `f-${n}`,
  ecosystem: 'npm',
  name: `pkg-${n}`,
  version: '1.0.0',
  isMalicious: false,
  openedAt: '2026-11-16T05:48:00.000Z',
  firstSeenAt: '2026-11-16T05:48:00.000Z',
  resolvedAt: null,
  acknowledgedAt: null,
  project: { id: project.id, name: project.name, slug: project.slug },
  advisory: { id: `GHSA-${n}`, summary: `advisory ${n}`, withdrawn: false },
});

async function open(page: Page) {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.route(`**/api/supply-chain/projects/${project.id}`, route =>
    route.fulfill({ json: { project, role: 'MEMBER' } })
  );
  await page.route(
    `**/api/supply-chain/projects/${project.id}/workflow`,
    route =>
      route.fulfill({
        json: {
          workflow: {
            state: 'ok',
            repository: { fullName: 'acme/web' },
            installation: 'active',
            lastScanAt: '2026-11-12T01:00:00.000Z',
            lineMayShift: false,
            findings: [],
            truncated: false,
            cliOnly: [],
          },
        },
      })
  );
  await page.route(
    `**/api/teams/${project.team.id}/findings**`,
    async route => {
      await new Promise(resolve => setTimeout(resolve, 300));
      await route.fulfill({
        json: {
          findings: Array.from({ length: 20 }, (_, i) => finding(i + 1)),
          truncated: false,
          nextCursor: null,
          limit: 200,
          counts: { malicious: 0, vulnerable: 20 },
        },
      });
    }
  );
  await page.goto(`/dashboard/projects/${project.id}#workflow`);
  await expect(
    page.getByTestId('findings-panel').getByTestId('inbox-item')
  ).toHaveCount(20);
}

test.describe('project screen: #workflow stays in view while findings load', () => {
  test('with the browser default (scroll anchoring on)', async ({ page }) => {
    await open(page);
    await expect(page.locator('#workflow')).toBeInViewport();
  });

  test('with scroll anchoring off', async ({ page }) => {
    await page.addInitScript(() => {
      document.addEventListener('DOMContentLoaded', () => {
        const style = document.createElement('style');
        style.textContent = '* { overflow-anchor: none !important }';
        document.head.appendChild(style);
      });
    });
    await open(page);
    await expect(page.locator('#workflow')).toBeInViewport();
  });
});
