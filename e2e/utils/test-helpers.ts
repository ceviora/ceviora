import { Page, expect } from '@playwright/test';
import { faker } from '@faker-js/faker';

/**
 * Wait for API response with specific status
 */
export async function waitForApiResponse(
  page: Page,
  urlPattern: string | RegExp,
  status: number = 200,
  timeout: number = 10000
) {
  return await page.waitForResponse(
    resp => {
      const matches = typeof urlPattern === 'string' 
        ? resp.url().includes(urlPattern)
        : urlPattern.test(resp.url());
      return matches && resp.status() === status;
    },
    { timeout }
  );
}

/**
 * Generate random test data
 */
export class TestDataGenerator {
  static generateAlert() {
    return {
      title: faker.hacker.phrase(),
      description: faker.lorem.paragraph(),
      severity: faker.helpers.arrayElement(['critical', 'high', 'medium', 'low']),
      cveId: `CVE-2024-${faker.number.int({ min: 10000, max: 99999 })}`,
      cvssScore: parseFloat(faker.number.float({ min: 0, max: 10, fractionDigits: 1 }).toFixed(1))
    };
  }
  
  static generateTarget() {
    return {
      name: faker.company.name() + ' ' + faker.hacker.noun(),
      type: faker.helpers.arrayElement(['npm_package', 'docker_image', 'github_repo', 'system']),
      identifier: faker.helpers.arrayElement([
        `${faker.hacker.noun()}/${faker.hacker.noun()}:${faker.system.semver()}`,
        `@${faker.company.name().toLowerCase()}/${faker.hacker.noun()}`,
        faker.internet.domainName()
      ]),
      vendor: faker.helpers.arrayElement(['Microsoft', 'Google', 'Amazon', 'Meta', 'Oracle']),
      version: faker.system.semver()
    };
  }
  
  static generateUser() {
    return {
      email: faker.internet.email(),
      name: faker.person.fullName(),
      role: faker.helpers.arrayElement(['ADMIN', 'ANALYST', 'VIEWER']),
      password: 'Test123!@#'
    };
  }
  
  static generateTeam() {
    return {
      name: faker.company.name() + ' Team',
      slug: faker.helpers.slugify(faker.company.name()).toLowerCase(),
      description: faker.company.catchPhrase()
    };
  }
}

/**
 * Custom assertions
 */
export class CustomAssertions {
  static async assertAlertVisible(page: Page, alertTitle: string) {
    const alert = page.getByRole('article').filter({ hasText: alertTitle });
    await expect(alert).toBeVisible();
    return alert;
  }
  
  static async assertNotificationReceived(page: Page, message: string, timeout: number = 5000) {
    const notification = page.getByTestId('notification-toast');
    await expect(notification).toBeVisible({ timeout });
    await expect(notification).toContainText(message);
  }
  
  static async assertApiCallSuccessful(response: any) {
    expect(response.ok()).toBeTruthy();
    expect(response.status()).toBeLessThan(400);
  }
  
  static async assertTableRowCount(page: Page, tableTestId: string, expectedCount: number) {
    const table = page.getByTestId(tableTestId);
    const rows = table.getByRole('row');
    await expect(rows).toHaveCount(expectedCount);
  }
}

/**
 * Performance helpers
 */
export class PerformanceHelpers {
  static async measurePageLoadTime(page: Page, url: string): Promise<number> {
    const startTime = Date.now();
    await page.goto(url);
    await page.waitForLoadState('networkidle');
    const endTime = Date.now();
    return endTime - startTime;
  }
  
  static async measureApiResponseTime(page: Page, apiCall: () => Promise<any>): Promise<number> {
    const startTime = Date.now();
    await apiCall();
    const endTime = Date.now();
    return endTime - startTime;
  }
  
  static async assertPageLoadTime(page: Page, url: string, maxTime: number) {
    const loadTime = await this.measurePageLoadTime(page, url);
    expect(loadTime).toBeLessThan(maxTime);
  }
}

/**
 * Accessibility helpers
 */
export class AccessibilityHelpers {
  static async checkPageAccessibility(page: Page) {
    // Check for proper heading hierarchy
    const headings = await page.locator('h1, h2, h3, h4, h5, h6').all();
    expect(headings.length).toBeGreaterThan(0);
    
    // Check for alt text on images
    const images = await page.locator('img').all();
    for (const img of images) {
      const alt = await img.getAttribute('alt');
      expect(alt).toBeTruthy();
    }
    
    // Check for proper form labels
    const inputs = await page.locator('input:not([type="hidden"])').all();
    for (const input of inputs) {
      const id = await input.getAttribute('id');
      if (id) {
        const label = page.locator(`label[for="${id}"]`);
        await expect(label).toHaveCount(1);
      }
    }
    
    // Check for ARIA labels on interactive elements
    const buttons = await page.locator('button').all();
    for (const button of buttons) {
      const text = await button.textContent();
      const ariaLabel = await button.getAttribute('aria-label');
      expect(text || ariaLabel).toBeTruthy();
    }
  }
  
  static async checkKeyboardNavigation(page: Page) {
    // Tab through interactive elements
    await page.keyboard.press('Tab');
    const focusedElement = await page.evaluate(() => document.activeElement?.tagName);
    expect(focusedElement).toBeTruthy();
    
    // Check skip links
    const skipLink = page.locator('[href="#main"], [href="#content"]').first();
    if (await skipLink.count() > 0) {
      await expect(skipLink).toBeVisible();
    }
  }
}

/**
 * Network helpers
 */
export class NetworkHelpers {
  static async interceptAndModifyRequest(
    page: Page,
    urlPattern: string | RegExp,
    modifier: (route: any) => void
  ) {
    await page.route(urlPattern, modifier);
  }
  
  static async simulateSlowNetwork(page: Page) {
    // Simulate 3G network
    await page.context().setOffline(false);
    await page.route('**/*', route => {
      setTimeout(() => route.continue(), 500);
    });
  }
  
  static async simulateOffline(page: Page) {
    await page.context().setOffline(true);
  }
  
  static async simulateApiError(page: Page, urlPattern: string | RegExp, errorCode: number = 500) {
    await page.route(urlPattern, route => {
      route.fulfill({
        status: errorCode,
        body: JSON.stringify({ error: `Simulated error ${errorCode}` })
      });
    });
  }
}

/**
 * Database helpers for test data
 */
export class DatabaseHelpers {
  static async clearTestData(teamSlug: string = 'e2e-test') {
    // This would connect to the database and clear test data
    // Implementation depends on database access in test environment
    logger.debug(`Clearing test data for team: ${teamSlug}`);
  }
  
  static async seedTestData(count: number = 10) {
    // This would seed the database with test data
    logger.debug(`Seeding ${count} test records`);
  }
}

/**
 * Screenshot helpers
 */
export class ScreenshotHelpers {
  static async takeScreenshot(page: Page, name: string, options: any = {}) {
    const defaultOptions = {
      fullPage: true,
      animations: 'disabled',
      path: `e2e/screenshots/${name}.png`
    };
    
    await page.screenshot({ ...defaultOptions, ...options });
  }
  
  static async compareScreenshots(page: Page, name: string, threshold: number = 0.2) {
    await expect(page).toHaveScreenshot(name, {
      maxDiffPixels: 100,
      threshold,
      animations: 'disabled'
    });
  }
}

/**
 * Wait helpers
 */
export class WaitHelpers {
  static async waitForElementsToLoad(page: Page, selector: string, count: number) {
    await page.waitForFunction(
      ({ selector, count }) => {
        const elements = document.querySelectorAll(selector);
        return elements.length >= count;
      },
      { selector, count },
      { timeout: 10000 }
    );
  }
  
  static async waitForTextToAppear(page: Page, text: string, timeout: number = 5000) {
    await page.waitForFunction(
      text => {
        return document.body.innerText.includes(text);
      },
      text,
      { timeout }
    );
  }
  
  static async waitForLoadingToComplete(page: Page) {
    // Wait for any loading indicators to disappear
    const loadingIndicators = page.locator('[data-testid*="loading"], .loading, .spinner');
    const count = await loadingIndicators.count();
    
    if (count > 0) {
      await loadingIndicators.first().waitFor({ state: 'hidden', timeout: 10000 });
    }
  }
}