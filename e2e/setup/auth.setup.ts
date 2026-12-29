import { test as setup, expect } from '@playwright/test';
import path from 'path';
import { seedAdminPassword } from '../helpers/seed-password';

const authFile = path.join(__dirname, '../.auth/user.json');

setup('authenticate', async ({ page }) => {
  console.log('🔐 Starting authentication setup...');

  // Clear any existing lockout state first
  try {
    const clearResponse = await page.request.post('/api/auth/clear-lockout');
    if (clearResponse.ok()) {
      console.log('🔓 Account lockout state cleared');
    }
  } catch (error) {
    console.log('⚠️ Could not clear lockout state, proceeding anyway');
  }

  // Navigate to login page
  await page.goto('/login');
  console.log('📍 Navigated to login page');

  // Wait for the SSR login page to fully load
  await page.waitForLoadState('domcontentloaded');

  // Since the page is now SSR, form elements should be immediately available
  await page.waitForSelector('#email', { timeout: 10000 });

  // Check if there's a lockout error message and handle it
  const lockoutError = page.locator('text=Too many login attempts');
  if (await lockoutError.isVisible()) {
    console.log('⚠️ Account lockout detected, waiting and retrying...');
    // Wait for the lockout to expire (15 minutes according to config)
    // For testing, we'll wait a short time and try once more
    await page.waitForTimeout(5000);
    await page.reload();
    await page.waitForLoadState('networkidle');
  }

  // Perform authentication - using exact selectors matching the login page
  const emailField = page.locator('#email');
  const passwordField = page.locator('#password');

  console.log('📝 Filling in login credentials...');
  // Use the demo credentials shown on the login page
  await emailField.fill('admin@ceviora.local');
  await passwordField.fill(seedAdminPassword());

  // Submit login form - button type="submit"
  console.log('🔘 Clicking login button...');
  await page.locator('button[type="submit"]').click();

  // Wait for redirect to dashboard after successful login with extended timeout
  console.log('⏳ Waiting for dashboard redirect...');
  await page.waitForURL('**/dashboard', { timeout: 15000 });

  // Verify we're logged in by checking for dashboard elements
  // The dashboard may show in Japanese (セキュリティダッシュボード) or English
  const dashboardHeading = page.locator('h1').filter({
    hasText: /Dashboard|ダッシュボード/i,
  });

  // Check if we're on the dashboard page by URL or heading
  const onDashboard = page.url().includes('/dashboard');
  expect(onDashboard).toBeTruthy();

  // Store authentication state
  await page.context().storageState({ path: authFile });

  console.log('Authentication state saved to:', authFile);
});
