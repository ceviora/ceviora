import { test, expect } from '@playwright/test';
import { seedAdminPassword } from '../helpers/seed-password';
import { resetLoginRateLimit } from '../helpers/login-rate-limit';

test.describe('Simple Login Test', () => {
  // A signed-in visitor is sent away from /login, so the sign-in screen is used signed out
  test.use({ storageState: { cookies: [], origins: [] } });

  // The login route allows 5 attempts per address in 15 minutes: start each test with an empty counter
  test.beforeEach(async () => {
    await resetLoginRateLimit();
  });

  test('should login successfully', async ({ page }) => {
    // Navigate to login page
    await page.goto('/login');

    // Wait for page to load
    await page.waitForLoadState('networkidle');

    // Fill in credentials
    await page.fill('input[type="email"]', 'admin@ceviora.local');
    await page.fill('input[type="password"]', seedAdminPassword());

    // Click the sign-in button (its aria-label is "Sign in" in English, the default)
    const loginButton = page.locator('button[type="submit"]');
    await expect(loginButton).toBeVisible();

    // Listen for the API response
    const responsePromise = page.waitForResponse(
      response =>
        response.url().includes('/api/auth/login') && response.status() === 200,
      { timeout: 10000 }
    );

    // Click login button
    await loginButton.click();

    // Wait for API response
    const response = await responsePromise;
    console.log('Login API response status:', response.status());

    // The page should navigate to dashboard
    await page.waitForURL('**/dashboard', { timeout: 10000 });

    // Verify we're on dashboard
    const url = page.url();
    expect(url).toContain('/dashboard');
    console.log('✅ Successfully navigated to dashboard:', url);
  });

  test('should handle login error', async ({ page }) => {
    // Navigate to login page
    await page.goto('/login');

    // Fill in wrong credentials
    await page.fill('input[type="email"]', 'wrong@example.com');
    await page.fill('input[type="password"]', 'wrongpassword');

    // Click login
    await page.locator('button[type="submit"]').click();

    // The screen says so, and stays on the login page
    await expect(
      page.getByText('The email address or password is incorrect')
    ).toBeVisible();
    await page.waitForTimeout(2000);
    const url = page.url();
    expect(url).toContain('/login');
    console.log('✅ Stayed on login page after failed login');
  });
});
