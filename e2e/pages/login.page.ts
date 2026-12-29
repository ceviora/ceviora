import { Page, Locator } from '@playwright/test';

export class LoginPage {
  readonly page: Page;
  readonly emailInput: Locator;
  readonly passwordInput: Locator;
  readonly signInButton: Locator;
  readonly rememberMeCheckbox: Locator;
  readonly forgotPasswordLink: Locator;
  readonly signUpLink: Locator;
  readonly errorMessage: Locator;
  readonly successMessage: Locator;
  readonly mfaCodeInput: Locator;
  readonly verifyMfaButton: Locator;
  
  constructor(page: Page) {
    this.page = page;
    
    // Login form elements
    this.emailInput = page.getByPlaceholder('Email');
    this.passwordInput = page.getByPlaceholder('Password');
    this.signInButton = page.getByRole('button', { name: /sign in/i });
    this.rememberMeCheckbox = page.getByRole('checkbox', { name: /remember me/i });
    this.forgotPasswordLink = page.getByRole('link', { name: /forgot password/i });
    this.signUpLink = page.getByRole('link', { name: /sign up/i });
    
    // Messages
    this.errorMessage = page.getByTestId('error-message');
    this.successMessage = page.getByTestId('success-message');
    
    // MFA elements
    this.mfaCodeInput = page.getByPlaceholder('Enter MFA code');
    this.verifyMfaButton = page.getByRole('button', { name: /verify/i });
  }
  
  async goto() {
    await this.page.goto('/login');
    await this.page.waitForLoadState('networkidle');
  }
  
  async login(email: string, password: string, rememberMe: boolean = false) {
    await this.emailInput.fill(email);
    await this.passwordInput.fill(password);
    
    if (rememberMe) {
      await this.rememberMeCheckbox.check();
    }
    
    await this.signInButton.click();
  }
  
  async loginWithMFA(email: string, password: string, mfaCode: string) {
    // First step: email and password
    await this.login(email, password);
    
    // Wait for MFA prompt
    await this.mfaCodeInput.waitFor({ state: 'visible', timeout: 5000 });
    
    // Second step: MFA code
    await this.mfaCodeInput.fill(mfaCode);
    await this.verifyMfaButton.click();
  }
  
  async waitForLoginSuccess() {
    // Wait for redirect to dashboard after successful login
    await this.page.waitForURL('**/dashboard', { timeout: 10000 });
  }
  
  async waitForLoginError() {
    await this.errorMessage.waitFor({ state: 'visible', timeout: 5000 });
  }
  
  async getErrorMessage(): Promise<string> {
    return await this.errorMessage.textContent() || '';
  }
  
  async getSuccessMessage(): Promise<string> {
    return await this.successMessage.textContent() || '';
  }
  
  async clickForgotPassword() {
    await this.forgotPasswordLink.click();
    await this.page.waitForURL('**/forgot-password');
  }
  
  async clickSignUp() {
    await this.signUpLink.click();
    await this.page.waitForURL('**/signup');
  }
  
  async isLoggedIn(): Promise<boolean> {
    // Check if we're on a protected page (not login)
    const url = this.page.url();
    return !url.includes('/login') && url.includes('/dashboard');
  }
  
  async clearForm() {
    await this.emailInput.clear();
    await this.passwordInput.clear();
  }
}