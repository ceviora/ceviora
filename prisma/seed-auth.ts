import { PrismaClient } from '../lib/generated/prisma/client';
import bcrypt from 'bcryptjs';
import { PASSWORD_HASH_COST } from '../app/lib/auth/password-cost';
import { createPrismaClient } from '../lib/prisma-client';
import { assertNotProduction } from './seed-guard';
import { resolveSeedPasswords } from './seed-credentials';

assertNotProduction('prisma/seed-auth.ts');

const seedPasswords = resolveSeedPasswords();

const prisma = createPrismaClient();

async function main() {
  console.log('🌱 Seeding authentication data...');

  // Clear existing users and teams
  await prisma.user.deleteMany();
  await prisma.team.deleteMany();

  // Create teams
  const defaultTeam = await prisma.team.create({
    data: {
      name: 'Default Team',
      slug: 'default-team',
      description: 'Default team for initial setup',
      isActive: true,
    },
  });

  // Create users with bcrypt passwords
  const adminPassword = await bcrypt.hash(
    seedPasswords.admin,
    PASSWORD_HASH_COST
  );
  const userPassword = await bcrypt.hash(
    seedPasswords.user,
    PASSWORD_HASH_COST
  );

  const adminUser = await prisma.user.create({
    data: {
      email: 'admin@ceviora.local',
      passwordHash: adminPassword,
      name: 'Admin User',
      role: 'ADMIN',
      emailVerified: true,
    },
  });

  const regularUser = await prisma.user.create({
    data: {
      email: 'user@ceviora.local',
      passwordHash: userPassword,
      name: 'Test User',
      role: 'USER',
      emailVerified: true,
    },
  });

  // Create team memberships
  await prisma.teamMember.create({
    data: {
      userId: adminUser.id,
      teamId: defaultTeam.id,
      role: 'OWNER',
    },
  });

  await prisma.teamMember.create({
    data: {
      userId: regularUser.id,
      teamId: defaultTeam.id,
      role: 'MEMBER',
    },
  });

  console.log('✅ Authentication data seeded');
}

main()
  .catch(e => {
    console.error('❌ Seed failed:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
