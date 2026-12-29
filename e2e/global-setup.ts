import { chromium, FullConfig } from '@playwright/test';
import { TestDataManager } from './fixtures/test-data';

// Simple logger for E2E tests
const logger = {
  debug: (message: string, data?: any) =>
    console.log(`[E2E Setup] ${message}`, data || ''),
  error: (message: string, error?: any) =>
    console.error(`[E2E Setup] ${message}`, error || ''),
};

async function globalSetup(config: FullConfig) {
  logger.debug('Starting global setup...');

  // Initialize test data manager
  const testDataManager = new TestDataManager();

  try {
    // Clean up any existing test data
    await testDataManager.cleanupTestData();
    logger.debug('Cleaned up existing test data');

    // Set up test environment with fresh data
    const testEnv = await testDataManager.setupTestEnvironment();
    logger.debug('Test environment ready:', testEnv.message);

    // For Discovery testing, we don't need complex test data
    // Just ensure environment variables are set for basic testing
    process.env.TEST_CEVIORA_PATH = process.env.PWD || process.cwd();
  } catch (error) {
    logger.error('Error setting up test data:', error);
    throw error;
  }

  logger.debug('Global setup completed successfully');
}

export default globalSetup;
