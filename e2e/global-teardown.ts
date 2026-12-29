import { FullConfig } from '@playwright/test';
import { TestDataManager } from './fixtures/test-data';

// Simple logger for E2E tests
const logger = {
  debug: (message: string, data?: any) => console.log(`[E2E Teardown] ${message}`, data || ''),
  error: (message: string, error?: any) => console.error(`[E2E Teardown] ${message}`, error || '')
};

async function globalTeardown(config: FullConfig) {
  logger.debug('Starting global teardown...');
  
  const testDataManager = new TestDataManager();
  
  try {
    // Clean up test data after all tests
    await testDataManager.cleanupTestData();
    logger.debug('Test data cleaned up successfully');
  } catch (error) {
    logger.error('Error during teardown:', error);
    // Don't throw in teardown to avoid masking test failures
  }
  
  logger.debug('Global teardown completed');
}

export default globalTeardown;