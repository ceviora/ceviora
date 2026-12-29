import { PrismaClient } from '../lib/generated/prisma/client';
import bcrypt from 'bcryptjs';
import { PASSWORD_HASH_COST } from '../app/lib/auth/password-cost';
import { createPrismaClient } from '../lib/prisma-client';
import { assertNotProduction } from './seed-guard';
import { resolveSeedPasswords } from './seed-credentials';
import { DEV_BYPASS_USER } from '../app/api/_lib/auth/dev-bypass';
import { seedNewsFeeds } from './seed-news-register';

assertNotProduction('prisma/seed.ts');

const seedPasswords = resolveSeedPasswords();

const prisma = createPrismaClient();

async function main() {
  console.log('🌱 Starting comprehensive database seed...');

  // The news feeds are registered only when SEED_NEWS_FEEDS=true and CEVIORA_CONTACT_URL is set (opt-in; the NVD
  // source is gone with the CVE feeds, 2026-11-13).
  const seededFeeds = await seedNewsFeeds(prisma);
  // The sample news hangs off an invented source, not off a real publisher's feed. It is inactive, so the crawler
  // never fetches it.
  const exampleSource = await prisma.securityNewsSource.upsert({
    where: { name: 'Example Feed (fictional)' },
    update: {},
    create: {
      name: 'Example Feed (fictional)',
      type: 'RSS',
      url: 'https://example.invalid/feed',
      isActive: false,
      registeredAt: new Date(),
    },
    select: { id: true },
  });

  // Create teams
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

  const securityTeam = await prisma.team.upsert({
    where: { slug: 'security-team' },
    update: {},
    create: {
      name: 'Security Team',
      slug: 'security-team',
      description: 'Dedicated security monitoring team',
      isActive: true,
    },
  });

  // Create users
  const adminPassword = await bcrypt.hash(
    seedPasswords.admin,
    PASSWORD_HASH_COST
  );

  const adminUser = await prisma.user.upsert({
    where: { email: 'admin@ceviora.local' },
    update: {},
    create: {
      // The id the opt-in development bypass acts as (DEV_BYPASS_USER): a seeded database always has that user
      id: DEV_BYPASS_USER.id,
      email: DEV_BYPASS_USER.email,
      passwordHash: adminPassword,
      name: 'Admin User',
      role: 'ADMIN',
      emailVerified: true,
    },
  });

  const adminMatches = await bcrypt.compare(
    seedPasswords.admin,
    adminUser.passwordHash
  );

  const userPassword = await bcrypt.hash(
    seedPasswords.user,
    PASSWORD_HASH_COST
  );

  const regularUser = await prisma.user.upsert({
    where: { email: 'user@ceviora.local' },
    update: {},
    create: {
      email: 'user@ceviora.local',
      passwordHash: userPassword,
      name: 'Test User',
      role: 'USER',
      emailVerified: true,
    },
  });

  const securityAnalyst = await prisma.user.upsert({
    where: { email: 'analyst@ceviora.local' },
    update: {},
    create: {
      email: 'analyst@ceviora.local',
      passwordHash: userPassword,
      name: 'Security Analyst',
      role: 'USER',
      emailVerified: true,
    },
  });

  // The upserts above leave an existing account as it is. When one already existed with another secret, the saved
  // values do not apply to it: say so (no value is printed).
  const userMatches = await bcrypt.compare(
    seedPasswords.user,
    regularUser.passwordHash
  );
  if (!adminMatches || !userMatches) {
    console.warn(
      'Existing accounts were left unchanged; the saved secrets do not apply to them. Run prisma/seed-users-fix.ts to re-create them.'
    );
  }

  // Create development user for testing
  const devUser = await prisma.user.upsert({
    where: { id: 'dev-user-1' },
    update: {},
    create: {
      id: 'dev-user-1',
      email: 'dev@ceviora.local',
      passwordHash: userPassword,
      name: 'Development User',
      role: 'ADMIN',
      emailVerified: true,
    },
  });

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

  await prisma.teamMember.upsert({
    where: {
      userId_teamId: {
        userId: securityAnalyst.id,
        teamId: securityTeam.id,
      },
    },
    update: {},
    create: {
      userId: securityAnalyst.id,
      teamId: securityTeam.id,
      role: 'ADMIN',
    },
  });

  // Add dev user to default team
  await prisma.teamMember.upsert({
    where: {
      userId_teamId: {
        userId: devUser.id,
        teamId: defaultTeam.id,
      },
    },
    update: {},
    create: {
      userId: devUser.id,
      teamId: defaultTeam.id,
      role: 'ADMIN',
    },
  });

  // Fictional sample news: invented IDs, an invented source and reserved example.invalid URLs. Nothing here is a real
  // advisory, product or vendor statement.
  const newsItems = [
    {
      sourceId: exampleSource.id,
      externalId: 'EXAMPLE-0001',
      title: '[Fictional sample] Critical ExampleLib Vulnerability Found',
      url: 'https://example.invalid/sample/1',
      publishedAt: new Date('2024-12-01'),
    },
    {
      sourceId: exampleSource.id,
      externalId: 'EXAMPLE-0002',
      title: '[Fictional sample] ExampleOS Privilege Escalation Vulnerability',
      url: 'https://example.invalid/sample/2',
      publishedAt: new Date('2024-12-05'),
    },
    {
      sourceId: exampleSource.id,
      externalId: 'EXAMPLE-0003',
      title:
        '[Fictional sample] Alert: Active Exploitation of ExampleRuntime Vulnerability',
      url: 'https://example.invalid/sample/3',
      publishedAt: new Date('2024-12-10'),
    },
    {
      sourceId: exampleSource.id,
      externalId: 'EXAMPLE-0004',
      title: '[Fictional sample] ExampleServer Buffer Overflow Vulnerability',
      url: 'https://example.invalid/sample/4',
      publishedAt: new Date('2024-12-12'),
    },
    {
      sourceId: exampleSource.id,
      externalId: 'EXAMPLE-0005',
      title:
        '[Fictional sample] New ExampleLogger Variant Discovered in the Wild',
      url: 'https://example.invalid/sample/5',
      publishedAt: new Date('2024-12-15'),
    },
  ];

  for (const newsData of newsItems) {
    await prisma.securityNews.upsert({
      where: {
        sourceId_externalId: {
          sourceId: newsData.sourceId,
          externalId: newsData.externalId,
        },
      },
      update: {},
      create: newsData,
    });
  }

  // Create notification settings
  await prisma.notificationSetting.create({
    data: {
      userId: adminUser.id,
      channel: 'EMAIL',
      isEnabled: true,
      severityFilter: ['CRITICAL', 'HIGH'],
      settings: {},
    },
  });

  await prisma.notificationSetting.create({
    data: {
      userId: adminUser.id,
      channel: 'SLACK',
      isEnabled: true,
      severityFilter: ['CRITICAL', 'HIGH', 'MEDIUM'],
      settings: {
        webhookUrl: 'https://hooks.slack.com/services/xxx',
      },
    },
  });

  await prisma.notificationSetting.create({
    data: {
      userId: regularUser.id,
      channel: 'EMAIL',
      isEnabled: true,
      severityFilter: ['CRITICAL'],
      settings: {},
    },
  });

  await prisma.notificationSetting.create({
    data: {
      userId: securityAnalyst.id,
      channel: 'IN_APP',
      isEnabled: true,
      severityFilter: ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'],
      settings: {},
    },
  });

  // Create some audit logs
  await prisma.auditLog.createMany({
    data: [
      {
        userId: adminUser.id,
        action: 'login',
        resource: 'session',
        ipAddress: '127.0.0.1',
        userAgent: 'Mozilla/5.0',
      },
      {
        userId: regularUser.id,
        action: 'login',
        resource: 'session',
        ipAddress: '192.168.1.100',
        userAgent: 'Chrome/120.0',
      },
    ],
  });

  // Create sample jobs
  await prisma.jobQueue.createMany({
    data: [
      {
        name: 'fetch_rss',
        status: 'COMPLETED',
        payload: { source: 'RSS', date: '2024-12-15' },
        result: { fetched: 150, processed: 145, errors: 5 },
        startedAt: new Date('2024-12-15T08:00:00Z'),
        completedAt: new Date('2024-12-15T08:05:00Z'),
      },
      {
        name: 'send_notifications',
        status: 'PENDING',
        payload: { type: 'daily_digest' },
      },
      {
        name: 'cleanup_old_logs',
        status: 'PENDING',
        payload: { daysToKeep: 30 },
      },
    ],
  });

  console.log('✅ Database seeded successfully!');
  console.log('\n📊 Seed Summary:');
  console.log(
    `  - ${seededFeeds} Security News Sources (opt-in: SEED_NEWS_FEEDS=true)`
  );
  console.log(`  - ${2} Teams`);
  console.log(`  - ${4} Users`);
  console.log(`  - ${newsItems.length} Security News Items`);
  console.log(`  - ${4} Notification Settings`);
  console.log(`  - Sample Audit Logs and Jobs`);
  console.log('✅ Seeded');
}

main()
  .then(async () => {
    await prisma.$disconnect();
  })
  .catch(async e => {
    console.error('❌ Seed failed:', e);
    await prisma.$disconnect();
    process.exit(1);
  });
