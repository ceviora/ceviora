import { faker } from '@faker-js/faker';
import { PrismaClient } from '@/lib/generated/prisma/client';
import { createPrismaClient } from '@/lib/prisma-client';
import { seedAdminPassword } from '../helpers/seed-password';

const prisma = createPrismaClient();

export class TestDataManager {
  async setupTestEnvironment() {
    // Ensure clean state and create admin user for E2E tests
    await this.cleanupTestData();

    // Ensure admin user exists for authentication tests
    await this.ensureAdminUser();

    return { message: 'Test environment ready for Discovery testing' };
  }

  async ensureAdminUser() {
    const adminEmail = 'admin@ceviora.local';

    try {
      // Check if admin user already exists
      const existingUser = await prisma.user.findUnique({
        where: { email: adminEmail },
      });

      if (!existingUser) {
        // Create admin user with the seed's admin password
        const bcrypt = require('@node-rs/argon2');
        const hashedPassword = await bcrypt.hash(seedAdminPassword());

        await prisma.user.create({
          data: {
            email: adminEmail,
            name: 'Admin User',
            role: 'ADMIN',
            passwordHash: hashedPassword,
            emailVerified: true,
          },
        });

        console.log('[E2E TestData] Admin user created for testing');
      } else {
        console.log('[E2E TestData] Admin user already exists');
      }
    } catch (error) {
      console.error('[E2E TestData] Error ensuring admin user:', error);
    }
  }

  async cleanupTestData() {
    try {
      // Simple cleanup approach - just clean up test users if any exist
      await prisma.user.deleteMany({
        where: { email: { endsWith: '@test.local' } },
      });

      console.log('[E2E TestData] Test data cleaned up successfully');
    } catch (error) {
      console.error('[E2E TestData] Error cleaning up test data:', error);
    }
  }

  async createUser(email: string, role: string = 'USER', teamId?: string) {
    return await prisma.user.create({
      data: {
        email,
        name: faker.person.fullName(),
        role: role as any,
        isActive: true,
      },
    });
  }
}

export const testDataManager = new TestDataManager();
