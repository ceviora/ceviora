import { test, expect, type Page } from '@playwright/test';
import { seedAdminPassword } from '../helpers/seed-password';
import { waitUntilInteractive } from '../helpers/form-ready';
import { resetLoginRateLimit } from '../helpers/login-rate-limit';

// The sign-in screen is English by default (app/lib/i18n). Its fields are found by id, the way e2e/setup/auth.setup.ts
// does, and the error by its text (app/lib/i18n/messages/auth.ts): the screen has no placeholder "Email" and no
// "error-message" test id any more.
const ADMIN_EMAIL = 'admin@ceviora.local';
const INVALID_MESSAGE = /The email address or password is incorrect/;

// The login route allows 5 attempts per address in 15 minutes, and this file signs in more often than that, so each
// test starts with an empty counter (in the Redis of the server under test: see e2e/helpers/login-rate-limit.ts)
// One worker runs the file's tests one after another (the config runs files fully parallel): they share one address's
// counter and one user, so tests signing in at the same moment would hit the limit above
test.describe.configure({ mode: 'default' });

test.beforeEach(async () => {
  await resetLoginRateLimit();
});

async function gotoLogin(page: Page, path = '/login') {
  await page.goto(path);
  await page.waitForLoadState('networkidle');
}

async function signIn(page: Page, email: string, password: string) {
  await page.locator('#email').fill(email);
  await page.locator('#password').fill(password);
  await page.locator('button[type="submit"]').click();
}

async function waitForDashboard(page: Page) {
  await page.waitForURL('**/dashboard', { timeout: 10000 });
}

test.describe('Authentication Flows', () => {
  // A signed-in visitor is sent away from /login, so these flows start signed out (the project's stored session is
  // for the tests that need one: see "signed-in session" below)
  test.use({ storageState: { cookies: [], origins: [] } });

  test('successful login with valid credentials', async ({ page }) => {
    await gotoLogin(page);

    // Verify login page is loaded
    await expect(page).toHaveTitle(/Ceviora/);
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();

    await signIn(page, ADMIN_EMAIL, seedAdminPassword());

    // Wait for successful login and redirect
    await waitForDashboard(page);
    await expect(page).toHaveURL(/.*dashboard/);

    // The navigation is there
    await expect(
      page.getByRole('link', { name: 'Overview' }).first()
    ).toBeVisible();

    // and, once the page is loaded with the new session, the sidebar shows who is signed in.
    await page.reload();
    await expect(page.getByTitle(ADMIN_EMAIL)).toContainText(ADMIN_EMAIL);
  });

  test('the sidebar shows who is signed in right after login (no reload)', async ({
    page,
  }) => {
    await gotoLogin(page);
    await signIn(page, ADMIN_EMAIL, seedAdminPassword());
    await waitForDashboard(page);
    await expect(page.getByTitle(ADMIN_EMAIL)).toBeVisible({ timeout: 10000 });
  });

  test('failed login with invalid credentials', async ({ page }) => {
    await gotoLogin(page);

    await signIn(page, 'invalid@test.local', 'wrongpassword');

    // Verify the error message is displayed
    const error = page.getByText(INVALID_MESSAGE);
    await expect(error).toBeVisible();
    expect(await error.textContent()).toContain(
      'The email address or password is incorrect'
    );

    // Verify we're still on login page
    await expect(page).toHaveURL(/.*login/);
  });

  test('login keeps a refreshable session (the refresh token alone keeps the visitor signed in)', async ({
    page,
    context,
  }) => {
    // The screen has no "remember me" option: every sign-in opens a session that the server keeps for the refresh
    // token's lifetime, and the cookies are session cookies of the browser (no fixed expiry)
    await gotoLogin(page);
    await signIn(page, ADMIN_EMAIL, seedAdminPassword());
    await waitForDashboard(page);

    // (the development cookie names: production prefixes them with __Host-, see app/api/_lib/auth/session-cookie.ts)
    const cookies = await context.cookies();
    const refresh = cookies.find(c => c.name === 'refresh_token');
    expect(refresh).toBeDefined();
    expect(refresh!.httpOnly).toBe(true);
    expect(cookies.some(c => c.name === 'access_token')).toBe(true);

    // The short-lived access token is gone, the refresh token is not: the dashboard renews the session
    await context.clearCookies({ name: 'access_token' });
    expect((await context.cookies()).some(c => c.name === 'access_token')).toBe(
      false
    );
    await page.goto('/dashboard');
    await expect(page).toHaveURL(/.*dashboard/);
    await expect
      .poll(async () =>
        (await context.cookies()).some(c => c.name === 'access_token')
      )
      .toBe(true);
    await expect(page.getByTitle(ADMIN_EMAIL)).toBeVisible({ timeout: 15000 });
  });

  test('session persistence across page refreshes', async ({ page }) => {
    await gotoLogin(page);
    await signIn(page, ADMIN_EMAIL, seedAdminPassword());
    await waitForDashboard(page);

    // Refresh page
    await page.reload();

    // Should still be logged in
    await expect(page).toHaveURL(/.*dashboard/);
    await expect(page.getByTitle(ADMIN_EMAIL)).toBeVisible();
  });

  test('redirect to original page after login', async ({ page }) => {
    // Try to access a protected page without auth
    await page.goto('/dashboard/inbox');

    // Should redirect to login, remembering where the visitor was going
    await expect(page).toHaveURL(/.*login/);
    await expect(page).toHaveURL(/next=%2Fdashboard%2Finbox/);

    // Login
    await signIn(page, ADMIN_EMAIL, seedAdminPassword());

    // Should redirect back to the inbox page
    await expect(page).toHaveURL(/.*dashboard\/inbox/);
  });

  test('handle concurrent login attempts', async ({ page, browser }) => {
    // Two separate browsers (own cookies) sign in as the same user
    const baseURL = test.info().project.use.baseURL;
    const context2 = await browser.newContext({ baseURL });
    const page2 = await context2.newPage();

    // Navigate both to login
    await gotoLogin(page);
    await gotoLogin(page2);

    // Login on first page
    await signIn(page, ADMIN_EMAIL, seedAdminPassword());
    await waitForDashboard(page);

    // Try to login on second page with same user
    await signIn(page2, ADMIN_EMAIL, seedAdminPassword());

    // Both should be logged in
    await expect(page).toHaveURL(/.*dashboard/);
    await expect(page2).toHaveURL(/.*dashboard/);

    await context2.close();
  });

  test('password field security', async ({ page }) => {
    await gotoLogin(page);

    // Verify password field is of type password
    const passwordField = page.locator('#password');
    await expect(passwordField).toHaveAttribute('type', 'password');

    // Verify the typed value is held by the field
    await passwordField.fill('Test123!@#');
    const value = await passwordField.inputValue();
    expect(value).toBe('Test123!@#');

    // But the actual display should be masked (can't directly test visual masking)
  });

  test('XSS prevention in login form', async ({ page }) => {
    await gotoLogin(page);

    let dialogOpened = false;
    page.on('dialog', async dialog => {
      dialogOpened = true;
      await dialog.dismiss();
    });

    // Try to inject script tag in email field. The form refuses a value that is not an email address before it sends
    // anything, so the field is made a plain text field to get the value to the server, which is what an attacker's
    // request would do. That is done after both fields are filled: each change of a field draws the form again, and
    // the email field gets its own type back.
    const xssPayload = '<script>alert("XSS")</script>';
    await waitUntilInteractive(page.locator('button[type="submit"]'));
    await page.locator('#email').fill(xssPayload);
    await page.locator('#password').fill('password');
    await page.locator('#email').evaluate(field => {
      (field as HTMLInputElement).type = 'text';
    });
    const answered = page.waitForResponse(
      response =>
        new URL(response.url()).pathname === '/api/auth/login' &&
        response.request().method() === 'POST'
    );
    await page.locator('button[type="submit"]').click();
    const response = await answered;
    // the value reached the server, and the server refused it
    expect(response.request().postDataJSON().email).toBe(xssPayload);
    expect(response.ok()).toBe(false);

    // The screen answers with its fixed message, and the payload is not rendered as markup
    const error = page.getByText(INVALID_MESSAGE);
    await expect(error).toBeVisible();
    const errorMessage = (await error.textContent()) || '';
    expect(errorMessage).not.toContain('<script>');
    expect(dialogOpened).toBe(false);
    await expect(page.locator('form script')).toHaveCount(0);
    await expect(page).toHaveURL(/.*login/);
  });
});

test.describe('Authentication Flows: signed-in session', () => {
  // The visitor signs in here, in a session of their own: signing out revokes it, and the project's stored session
  // (e2e/.auth/user.json) is shared with every other test
  test.use({ storageState: { cookies: [], origins: [] } });

  test('logout flow', async ({ page }) => {
    await gotoLogin(page);
    await signIn(page, ADMIN_EMAIL, seedAdminPassword());
    await waitForDashboard(page);

    // Verify we're logged in
    await page.reload();
    await expect(page.getByTitle(ADMIN_EMAIL)).toBeVisible();

    // Logout
    await page.getByRole('button', { name: 'Sign out' }).click();

    // Verify redirect to login page
    await expect(page).toHaveURL(/.*login/);

    // Try to access protected page
    await page.goto('/dashboard');

    // Should redirect back to login
    await expect(page).toHaveURL(/.*login/);
  });
});
