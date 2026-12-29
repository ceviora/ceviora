import { PrismaClient } from '../lib/generated/prisma/client';
import bcrypt from 'bcryptjs';
import { PASSWORD_HASH_COST } from '../app/lib/auth/password-cost';
import { createPrismaClient } from '../lib/prisma-client';
import { assertNotProduction } from './seed-guard';
import { resolveSeedPasswords } from './seed-credentials';

assertNotProduction('prisma/seed-users-fix.ts');

const seedPasswords = resolveSeedPasswords();

const prisma = createPrismaClient();

async function main() {
  console.log('🌱 Seeding users...');

  // Create teams first
  const defaultTeam = await prisma.team.upsert({
    where: { slug: 'default-team' },
    update: {},
    create: {
      name: 'Default Team',
      slug: 'default-team',
      description: 'Default team for initial setup',
      isActive: true,
    },
  });

  console.log('✅ Team created:', defaultTeam.name);

  // Create users with bcrypt passwords
  const adminPassword = await bcrypt.hash(
    seedPasswords.admin,
    PASSWORD_HASH_COST
  );
  const userPassword = await bcrypt.hash(
    seedPasswords.user,
    PASSWORD_HASH_COST
  );

  const adminUser = await prisma.user.upsert({
    where: { email: 'admin@ceviora.local' },
    update: {
      passwordHash: adminPassword,
      emailVerified: true,
      failedLoginAttempts: 0,
      lockedUntil: null,
    },
    create: {
      email: 'admin@ceviora.local',
      passwordHash: adminPassword,
      name: 'Admin User',
      role: 'ADMIN',
      emailVerified: true,
    },
  });

  console.log('✅ Admin user created:', adminUser.email);

  const regularUser = await prisma.user.upsert({
    where: { email: 'user@ceviora.local' },
    update: {
      passwordHash: userPassword,
      emailVerified: true,
      failedLoginAttempts: 0,
      lockedUntil: null,
    },
    create: {
      email: 'user@ceviora.local',
      passwordHash: userPassword,
      name: 'Test User',
      role: 'USER',
      emailVerified: true,
    },
  });

  console.log('✅ Regular user created:', regularUser.email);

  // Create team memberships
  await prisma.teamMember.upsert({
    where: {
      userId_teamId: {
        userId: adminUser.id,
        teamId: defaultTeam.id,
      },
    },
    update: {},
    create: {
      userId: adminUser.id,
      teamId: defaultTeam.id,
      role: 'OWNER',
    },
  });

  await prisma.teamMember.upsert({
    where: {
      userId_teamId: {
        userId: regularUser.id,
        teamId: defaultTeam.id,
      },
    },
    update: {},
    create: {
      userId: regularUser.id,
      teamId: defaultTeam.id,
      role: 'MEMBER',
    },
  });

  console.log('✅ Team memberships created');
  console.log('✅ Seeded');
}

main()
  .catch(e => {
    console.error('❌ Seed failed:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
