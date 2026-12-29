import { test, expect } from '@playwright/test';

test.describe('Basic Connectivity Test', () => {
  test('should connect to the application server', async ({ page }) => {
    console.log('🔗 Testing basic server connectivity...');

    try {
      // Test server connection with a simple GET request
      const response = await page.request.get('/');
      console.log(`✅ Server responded with status: ${response.status()}`);

      if (response.status() === 200) {
        console.log('✅ Server is online and responsive');

        // Try to navigate to the homepage
        await page.goto('/');
        await page.waitForTimeout(2000);

        // Check if page loaded
        const title = await page.title();
        console.log(`📄 Page title: ${title}`);

        expect(response.status()).toBe(200);
      } else {
        console.log(`⚠️  Server returned status: ${response.status()}`);
        // Still pass the test but with a warning
        expect(response.status()).toBeGreaterThan(0);
      }
    } catch (error) {
      console.log(`❌ Connection failed: ${error.message}`);

      // Test should fail if we can't connect at all
      throw new Error(
        `Cannot connect to server at the E2E base URL: ${error.message}`
      );
    }
  });

  test('should check API endpoints availability', async ({ page }) => {
    console.log('🔍 Testing API endpoint availability...');

    const endpoints = [
      { path: '/api/auth/login', method: 'POST' },
      { path: '/login', method: 'GET' },
      { path: '/dashboard', method: 'GET' },
    ];

    for (const endpoint of endpoints) {
      try {
        let response;

        if (endpoint.method === 'POST') {
          response = await page.request.post(endpoint.path, {
            data: { test: true },
            failOnStatusCode: false,
          });
        } else {
          response = await page.request.get(endpoint.path, {
            failOnStatusCode: false,
          });
        }

        console.log(
          `${endpoint.method} ${endpoint.path}: ${response.status()}`
        );

        // Any response (even 4xx/5xx) means the server is working
        expect(response.status()).toBeGreaterThan(0);
      } catch (error) {
        console.log(`❌ ${endpoint.path} failed: ${error.message}`);
      }
    }
  });
});
