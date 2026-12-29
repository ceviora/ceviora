import { Page, Locator } from '@playwright/test';

export abstract class BasePage {
  readonly page: Page;
  readonly navBar: Locator;
  readonly userMenu: Locator;
  readonly notificationIcon: Locator;
  readonly searchBar: Locator;
  
  constructor(page: Page) {
    this.page = page;
    this.navBar = page.getByRole('navigation');
    this.userMenu = page.getByTestId('user-menu');
    this.notificationIcon = page.getByTestId('notification-icon');
    this.searchBar = page.getByPlaceholder('Search...');
  }
  
  async waitForPageLoad() {
    await this.page.waitForLoadState('networkidle');
  }
  
  async navigateToPage(path: string) {
    await this.page.goto(path);
    await this.waitForPageLoad();
  }
  
  async logout() {
    await this.userMenu.click();
    await this.page.getByRole('button', { name: 'Sign out' }).click();
    await this.page.waitForURL('**/login');
  }
  
  async getNotificationCount(): Promise<number> {
    const badge = this.notificationIcon.locator('.badge');
    const text = await badge.textContent();
    return parseInt(text || '0', 10);
  }
  
  async openNotifications() {
    await this.notificationIcon.click();
    await this.page.getByTestId('notification-panel').waitFor({ state: 'visible' });
  }
  
  async search(query: string) {
    await this.searchBar.fill(query);
    await this.page.keyboard.press('Enter');
    await this.page.waitForResponse(resp => 
      resp.url().includes('/api/search') && resp.status() === 200
    );
  }
  
  // Common navigation methods
  async goToDashboard() {
    await this.page.getByRole('link', { name: 'Dashboard' }).click();
    await this.page.waitForURL('**/dashboard');
  }
  
  async goToAlerts() {
    await this.page.getByRole('link', { name: 'Alerts' }).click();
    await this.page.waitForURL('**/alerts');
  }
  
  async goToTargets() {
    await this.page.getByRole('link', { name: 'Targets' }).click();
    await this.page.waitForURL('**/targets');
  }
  
  async goToTeams() {
    await this.page.getByRole('link', { name: 'Teams' }).click();
    await this.page.waitForURL('**/teams');
  }
}