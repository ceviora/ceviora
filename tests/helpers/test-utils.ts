/**
 * Test Utilities - Emergency Infrastructure Fix
 * Provides shared test utilities for integration tests
 * Single responsibility: Common test helper functions
 */

import { prisma } from '../../app/lib/prisma';
import { v4 as uuidv4 } from 'uuid';

export interface CreateTestUserOptions {
  email: string;
  name: string;
  id?: string;
}

export interface TestUser {
  id: string;
  email: string;
  name: string;
}

export interface CleanupTestDataOptions {
  userId: string;
}

/**
 * Create a test user for integration testing
 * @param options User creation options
 * @returns Created test user
 */
export async function createTestUser(
  options: CreateTestUserOptions
): Promise<TestUser> {
  const userId = options.id || uuidv4();

  try {
    // Create user with minimal required fields
    const user = await prisma.user.create({
      data: {
        id: userId,
        email: options.email,
        name: options.name,
        // The password is never used to log in: tests authenticate by mocking the session
        passwordHash: 'test-only-not-a-real-hash',
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    });

    return {
      id: user.id,
      email: user.email,
      name: user.name,
    };
  } catch (error) {
    console.error('Failed to create test user:', error);
    throw new Error(`Test user creation failed: ${error}`);
  }
}

/**
 * Clean up test data for a user
 * @param options Cleanup options
 */
export async function cleanupTestData(
  options: CleanupTestDataOptions
): Promise<void> {
  try {
    // Clean up in dependency order to avoid foreign key violations
    await prisma.user.delete({
      where: { id: options.userId },
    });

    console.log(`Test data cleaned up for user: ${options.userId}`);
  } catch (error) {
    console.error('Failed to cleanup test data:', error);
    // Don't throw error to prevent test failures due to cleanup issues
  }
}

/**
 * Create a test database transaction for isolated testing
 * @param testFn Test function to run in transaction
 */
export async function withTestTransaction<T>(
  testFn: (tx: typeof prisma) => Promise<T>
): Promise<T> {
  return prisma.$transaction(testFn);
}

/**
 * Wait for a condition to be met (useful for async operations)
 * @param condition Function that returns true when condition is met
 * @param timeout Timeout in milliseconds (default: 5000)
 * @param interval Check interval in milliseconds (default: 100)
 */
export async function waitForCondition(
  condition: () => Promise<boolean> | boolean,
  timeout: number = 5000,
  interval: number = 100
): Promise<void> {
  const startTime = Date.now();

  while (Date.now() - startTime < timeout) {
    const result = await condition();
    if (result) {
      return;
    }
    await new Promise(resolve => setTimeout(resolve, interval));
  }

  throw new Error(`Condition not met within ${timeout}ms`);
}

/**
 * Create a mock Next.js request for testing API routes
 * @param url Request URL
 * @param options Request options
 */
export function createMockRequest(
  url: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: any;
  } = {}
) {
  return {
    url,
    method: options.method || 'GET',
    headers: new Map(Object.entries(options.headers || {})),
    json: async () => options.body,
    text: async () => JSON.stringify(options.body),
  };
}

export default {
  createTestUser,
  cleanupTestData,
  withTestTransaction,
  waitForCondition,
  createMockRequest,
};
