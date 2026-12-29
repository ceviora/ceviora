import { test, expect } from '@playwright/test';

test.describe('Smoke Tests', () => {
  test('application is accessible', async ({ page }) => {
    // Navigate to home page
    await page.goto('/');

    // Verify page loads
    await expect(page).toHaveTitle(/Ceviora/i);

    // Check for main elements
    const mainContent = page.locator('main, #main, [role="main"]').first();
    await expect(mainContent).toBeVisible();
  });

  // A signed-in visitor is sent away from /login and "/", so the sign-in screen is checked signed out. Its fields are
  // found by their labels (the screen is English by default; the placeholders are "you@example.com" and dots).
  test.describe('signed out', () => {
    test.use({ storageState: { cookies: [], origins: [] } });

    test('login page is accessible', async ({ page }) => {
      await page.goto('/login');

      // Verify login page elements
      await expect(page.getByLabel('Email address')).toBeVisible();
      await expect(page.getByLabel('Password')).toBeVisible();
      await expect(
        page.getByRole('button', { name: /sign in/i })
      ).toBeVisible();
    });

    test('the root sends a visitor without a session to the sign-in screen', async ({
      page,
    }) => {
      // "/" redirects to /dashboard, and the proxy sends a visitor without a session on to /login
      await page.goto('/');
      await expect(page).toHaveURL(/\/login/);
      await expect(
        page.getByRole('button', { name: /sign in/i })
      ).toBeVisible();
    });
  });

  test('API health check', async ({ request }) => {
    const response = await request.get('/api/health');

    // API should respond
    expect(response.ok()).toBeTruthy();
    expect(response.status()).toBe(200);
  });

  test('static assets load correctly', async ({ page }) => {
    await page.goto('/');

    // Check CSS loaded
    const hasStyles = await page.evaluate(() => {
      const styles = window.getComputedStyle(document.body);
      return styles.length > 0;
    });
    expect(hasStyles).toBeTruthy();

    // Check JavaScript loaded
    const hasJS = await page.evaluate(() => {
      return (
        typeof window.React !== 'undefined' ||
        typeof window.next !== 'undefined'
      );
    });
    expect(hasJS).toBeTruthy();
  });

  test('responsive design works', async ({ page }) => {
    await page.goto('/');

    // Desktop view
    await page.setViewportSize({ width: 1920, height: 1080 });
    await expect(page.locator('body')).toBeVisible();

    // Mobile view
    await page.setViewportSize({ width: 375, height: 667 });
    await expect(page.locator('body')).toBeVisible();
  });
});
