import { Page } from '@playwright/test';
import { BasePage } from './base.page';

/**
 * The dashboard shell (the inbox overview). The page objects for the removed alert / target / report screens were
 * deleted with the legacy CVE monitoring feature (2026-11-13).
 */
export class DashboardPage extends BasePage {
  constructor(page: Page) {
    super(page);
  }

  async goto() {
    await this.navigateToPage('/dashboard');
  }
}
