/**
 * WCAG 2.2 AA checks that a script can make, on every screen (W1, 2026-12-05). It reads the pages and changes nothing:
 * no click, no typing, no submit. It is not part of the merge gate (E2E is not in it); run it with
 *   E2E_BASE_URL=http://localhost:33300 pnpm exec playwright test e2e/tests/a11y.spec.ts --project=chromium
 * The checks a script cannot make (screen reader, voice control, 200% in Japanese, 1.4.1 by eye) are done by hand
 * before a release.
 * Precondition: the signed-in user's team has at least one project (the seed does not create one; add a project
 * first). Without one, the project-detail checks fail; the titles check leaves that route out.
 */
import { test, expect, type Page } from '@playwright/test';
import {
  contrastFailures,
  smallTargetFailures,
  structureFailures,
} from '../helpers/a11y-checks';

interface Route {
  name: string;
  url: string;
  /** Signed-out: /login sends a signed-in visitor away */
  anon?: boolean;
}

const ROUTES: Route[] = [
  { name: 'login', url: '/login', anon: true },
  { name: 'overview', url: '/dashboard' },
  { name: 'inbox', url: '/dashboard/inbox' },
  { name: 'projects', url: '/dashboard/projects' },
  { name: 'project detail', url: 'PROJECT' },
  { name: 'vendors', url: '/dashboard/vendors' },
  { name: 'settings account', url: '/dashboard/settings' },
  { name: 'settings notifications', url: '/dashboard/settings/notifications' },
  { name: 'settings team', url: '/dashboard/settings/team' },
  { name: 'settings github', url: '/dashboard/settings/github' },
  { name: 'admin', url: '/dashboard/admin' },
  { name: 'admin news feeds', url: '/dashboard/admin/news-feeds' },
  { name: 'admin osv', url: '/dashboard/admin/osv' },
  { name: 'admin vendors', url: '/dashboard/admin/vendors' },
  { name: 'admin new incident', url: '/dashboard/admin/vendor-incidents/new' },
  { name: 'licenses', url: '/dashboard/licenses' },
];

const SIGNED_OUT = { cookies: [], origins: [] };

/** The project's own page needs an id: take the first project in the list (none: the per-route checks fail; the titles check leaves the route out) */
async function projectUrl(page: Page): Promise<string | null> {
  await page.goto('/dashboard/projects', { waitUntil: 'networkidle' });
  const hrefs = await page
    .locator('a[href^="/dashboard/projects/"]')
    .evaluateAll(as => as.map(a => a.getAttribute('href') ?? ''));
  return hrefs.find(h => /^\/dashboard\/projects\/[^/?#]+$/.test(h)) ?? null;
}

async function open(page: Page, route: Route): Promise<boolean> {
  const url = route.url === 'PROJECT' ? await projectUrl(page) : route.url;
  if (!url) return false;
  await page.goto(url, { waitUntil: 'networkidle' });
  // a screen that loads its data draws the h1 only once the sign-in and the data have settled
  await page
    .locator('h1')
    .first()
    .waitFor({ state: 'visible', timeout: 15_000 });
  await page.waitForTimeout(500);
  return true;
}

test.describe('titles', () => {
  test('every screen has its own title (2.4.2)', async ({
    browser,
    baseURL,
  }) => {
    test.setTimeout(180_000);
    const titles = new Map<string, string>();
    for (const route of ROUTES) {
      const context = await browser.newContext({
        baseURL: baseURL!,
        storageState: route.anon ? SIGNED_OUT : 'e2e/.auth/user.json',
      });
      const page = await context.newPage();
      try {
        if (!(await open(page, route))) continue;
        const title = await page.title();
        expect(title, `${route.name}: has the product name last`).toMatch(
          /.+ — Ceviora$/
        );
        const earlier = titles.get(title);
        expect(
          earlier,
          `${route.name} repeats the title of ${earlier}`
        ).toBeUndefined();
        titles.set(title, route.name);
      } finally {
        await context.close();
      }
    }
    expect(titles.size).toBeGreaterThanOrEqual(15);
  });
});

for (const route of ROUTES) {
  test.describe(route.name, () => {
    if (route.anon) test.use({ storageState: SIGNED_OUT });

    test('structure, names and references', async ({ page }) => {
      const found = await open(page, route);
      expect(
        found,
        'needs at least one project in the signed-in team (the seed does not create one)'
      ).toBe(true);
      expect(await page.evaluate(structureFailures)).toEqual([]);
    });

    test('reflows at 320px without a sideways scroll (1.4.10)', async ({
      page,
    }) => {
      await page.setViewportSize({ width: 320, height: 568 });
      const found = await open(page, route);
      expect(
        found,
        'needs at least one project in the signed-in team (the seed does not create one)'
      ).toBe(true);
      const { scrollWidth, clientWidth } = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      }));
      expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
    });

    test('targets are 24px, or spaced (2.5.8)', async ({ page }) => {
      const found = await open(page, route);
      expect(
        found,
        'needs at least one project in the signed-in team (the seed does not create one)'
      ).toBe(true);
      expect(await page.evaluate(smallTargetFailures)).toEqual([]);
    });

    for (const scheme of ['light', 'dark'] as const) {
      test(`text contrast in ${scheme} (1.4.3)`, async ({ page }) => {
        await page.emulateMedia({ colorScheme: scheme });
        const found = await open(page, route);
        expect(
          found,
          'needs at least one project in the signed-in team (the seed does not create one)'
        ).toBe(true);
        expect(await page.evaluate(contrastFailures)).toEqual([]);
      });
    }
  });
}
