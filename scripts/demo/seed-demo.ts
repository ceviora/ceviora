/**
 * The sample data of `./ceviora demo`. Run by the one-off `seed` service of docker-compose.demo.yml, from
 * the `tools` image, and by nothing else. It refuses to run unless the explicit mark is set and the database is the demo
 * database (scripts/demo/seed-demo-guard.ts); prisma/seed.ts and prisma/seed-guard.ts are untouched.
 *
 * Loading twice adds nothing: the same ids are written once, and only the clock moves on. When the demo was loaded in the other language, the demo
 * data is replaced (only the demo's own rows), so that the screens and the data agree; the person's own choices in the
 * demo (an acknowledged finding) stay as long as the language stays.
 *
 * Environment: DATABASE_URL (the demo database as ceviora_app), CEVIORA_DEMO_SEED, CEVIORA_DEMO_LOCALE (en or ja),
 * CEVIORA_DEMO_PASSWORD (the demo user's password; never printed).
 */
import bcrypt from 'bcryptjs';
import { randomBytes } from 'node:crypto';
import { PASSWORD_HASH_COST } from '../../app/lib/auth/password-cost';
import { errorCode } from '../../app/lib/monitoring/error-code';
import { createPrismaClient } from '../../lib/prisma-client';
import { assertNotProduction } from '../../prisma/seed-guard';
import {
  DEMO_ADMIN_EMAIL,
  DEMO_DATABASE,
  DEMO_TEAM_SLUG,
  demoDatabaseTarget,
  demoSeedRefusal,
} from './seed-demo-guard';
import {
  buildDemoPlan,
  demoTeamDescription,
  isDemoLocale,
  type DemoLocale,
  type DemoPlan,
} from './demo-data';

type Db = ReturnType<typeof createPrismaClient>;
type Tx = Parameters<Parameters<Db['$transaction']>[0]>[0];

const say = (line: string) => console.log(`demo seed: ${line}`);

function fail(why: string): never {
  console.error(`demo seed: refused: ${why}`);
  process.exit(1);
}

async function passwordHashFor(plan: DemoPlan['users'][number]) {
  const secret = plan.canSignIn
    ? (process.env['CEVIORA_DEMO_PASSWORD'] ?? '')
    : randomBytes(32).toString('hex');
  if (secret.length < 12) fail('CEVIORA_DEMO_PASSWORD is missing or too short');
  return bcrypt.hash(secret, PASSWORD_HASH_COST);
}

/** Removes the demo's own rows (found by their fixed ids), the users excepted. */
export async function purge(tx: Tx, plan: DemoPlan): Promise<void> {
  const vendorIds = plan.vendors.map(v => v.id);
  const incidentIds = plan.incidents.map(i => i.id);
  // The team goes first: its projects, findings, periods, members, team vendors, notices and the GitHub rows follow it
  await tx.team.deleteMany({ where: { slug: DEMO_TEAM_SLUG } });
  await tx.vendorIncident.deleteMany({ where: { id: { in: incidentIds } } });
  await tx.saasVendor.deleteMany({ where: { id: { in: vendorIds } } });
  await tx.osvAdvisory.deleteMany({
    where: { id: { in: plan.advisories.map(a => a.id) } },
  });
  await tx.securityNewsSource.deleteMany({ where: { id: plan.news.sourceId } });
  await tx.osvSyncRun.deleteMany({ where: { id: plan.syncRun.id } });
}

/**
 * The demo was loaded before, in the same language: only the clock moves on, so that the projects do not look unchecked
 * after a week (the last check, the last OSV sync, the last read of the GitHub repository). Nothing a person did is touched.
 */
export async function refreshClock(tx: Tx, plan: DemoPlan): Promise<void> {
  await tx.osvSyncRun.updateMany({
    where: { id: plan.syncRun.id },
    data: {
      startedAt: plan.syncRun.startedAt,
      finishedAt: plan.syncRun.finishedAt,
      rematchedAt: plan.syncRun.finishedAt,
    },
  });
  for (const p of plan.projects) {
    const newest = p.snapshots[p.snapshots.length - 1]!;
    await tx.dependencySnapshot.updateMany({
      where: { id: newest.id },
      data: { createdAt: newest.createdAt },
    });
    await tx.projectRefHead.updateMany({
      where: { projectId: p.id, ref: newest.ref },
      data: { lastSeenAt: p.headLastSeenAt },
    });
    if (p.github)
      await tx.githubRepository.updateMany({
        where: { id: plan.github.repositoryId },
        data: {
          lastSyncedAt: p.headLastSeenAt,
          lastWorkflowScanAt: p.headLastSeenAt,
        },
      });
  }
}

type Person = (who: 'admin' | 'teammate' | null) => string | null;

interface Accounts {
  adminId: string;
  teammateId: string;
  person: Person;
}

/** The demo users (kept across a reload: they are upserted), the demo team and its members. */
async function writeAccounts(tx: Tx, plan: DemoPlan): Promise<Accounts> {
  const userIds = new Map<string, string>();
  for (const u of plan.users) {
    const passwordHash = await passwordHashFor(u);
    const row = await tx.user.upsert({
      where: { email: u.email },
      update: { name: u.name, passwordHash, role: u.role, emailVerified: true },
      create: {
        id: u.id,
        email: u.email,
        name: u.name,
        passwordHash,
        role: u.role,
        emailVerified: true,
      },
      select: { id: true },
    });
    userIds.set(u.email, row.id);
  }
  const adminId = userIds.get(DEMO_ADMIN_EMAIL)!;
  const teammateId = [...userIds.values()].find(id => id !== adminId)!;
  const person = (who: 'admin' | 'teammate' | null) =>
    who === 'admin' ? adminId : who === 'teammate' ? teammateId : null;

  await tx.team.create({
    data: {
      id: plan.team.id,
      slug: plan.team.slug,
      name: plan.team.name,
      description: plan.team.description,
      isActive: true,
    },
  });
  for (const u of plan.users)
    await tx.teamMember.create({
      data: {
        userId: userIds.get(u.email)!,
        teamId: plan.team.id,
        role: u.memberRole,
      },
    });
  return { adminId, teammateId, person };
}

/** The OSV sync run and the advisories with the packages and versions they name. */
async function writeAdvisories(tx: Tx, plan: DemoPlan): Promise<void> {
  await tx.osvSyncRun.create({
    data: {
      id: plan.syncRun.id,
      ecosystem: 'npm',
      status: 'succeeded',
      startedAt: plan.syncRun.startedAt,
      finishedAt: plan.syncRun.finishedAt,
      advisoryCount: plan.syncRun.advisoryCount,
      rematchedAt: plan.syncRun.finishedAt,
    },
  });
  for (const a of plan.advisories) {
    await tx.osvAdvisory.create({
      data: {
        id: a.id,
        modified: a.modified,
        published: a.published,
        isMalicious: a.isMalicious,
        aliases: [],
        summary: a.summary,
        raw: a.raw as object,
        syncedAt: plan.syncRun.startedAt,
        severity: a.severity,
        severitySource: a.severitySource,
        cvss: a.cvss,
        ecosystems: {
          create: { ecosystem: 'npm', modified: a.modified },
        },
        versions: {
          create: a.versions.map(version => ({
            ecosystem: 'npm',
            name: a.name,
            version,
          })),
        },
        ranges:
          a.fixed === null
            ? undefined
            : {
                create: {
                  ecosystem: 'npm',
                  name: a.name,
                  rangeType: 'SEMVER',
                  introduced: '0',
                  fixed: a.fixed,
                },
              },
      },
    });
  }
}

/** The projects with their dependencies, snapshots, heads, findings and the earlier periods of a finding. */
async function writeProjects(
  tx: Tx,
  plan: DemoPlan,
  accounts: Accounts
): Promise<void> {
  const { adminId, person } = accounts;
  for (const p of plan.projects) {
    await tx.supplyChainProject.create({
      data: {
        id: p.id,
        teamId: plan.team.id,
        name: p.name,
        slug: p.slug,
        createdById: adminId,
      },
    });
    await tx.componentSet.create({
      data: {
        id: p.set.id,
        projectId: p.id,
        digest: p.set.digest,
        componentCount: p.set.components.length,
        components: {
          create: p.set.components.map(c => ({
            ecosystem: 'npm',
            ...c,
          })),
        },
      },
    });
    for (const [index, s] of p.snapshots.entries())
      await tx.dependencySnapshot.create({
        data: {
          id: s.id,
          projectId: p.id,
          componentSetId: p.set.id,
          ref: s.ref,
          commitSha: s.commitSha,
          lockfileKind: s.lockfileKind,
          osvSyncId: index === p.snapshots.length - 1 ? plan.syncRun.id : null,
          createdAt: s.createdAt,
        },
      });
    const newest = p.snapshots[p.snapshots.length - 1]!;
    await tx.projectRefHead.create({
      data: {
        projectId: p.id,
        ref: newest.ref,
        snapshotId: newest.id,
        lastSeenAt: p.headLastSeenAt,
        anchorSetId: p.set.id,
        anchorAt: p.snapshots[0]!.createdAt,
      },
    });
    for (const f of p.findings) {
      await tx.projectFinding.create({
        data: {
          id: f.id,
          projectId: p.id,
          advisoryId: f.advisoryId,
          ecosystem: 'npm',
          name: f.name,
          version: f.version,
          isMalicious: f.isMalicious,
          severity: f.severity,
          firstSeenAt: f.firstSeenAt,
          openedAt: f.openedAt,
          // a finding that was already handled was also announced; the open ones wait for the notices to be on
          notifiedAt: f.resolvedAt ? f.openedAt : null,
          resolvedAt: f.resolvedAt,
          acknowledgedAt: f.acknowledgedAt,
          acknowledgedById: person(f.acknowledgedBy),
        },
      });
      if (f.earlier)
        await tx.projectFindingPeriod.create({
          data: {
            id: f.earlier.id,
            findingId: f.id,
            projectId: p.id,
            isMalicious: f.isMalicious,
            openedAt: f.earlier.openedAt,
            resolvedAt: f.earlier.resolvedAt,
            acknowledgedAt: f.earlier.acknowledgedAt,
            acknowledgedById: person(f.earlier.acknowledgedBy),
          },
        });
    }
  }
}

/** The GitHub rows only make the workflow check readable: no App is configured here and nothing is fetched. */
async function writeGithub(
  tx: Tx,
  plan: DemoPlan,
  adminId: string,
  now: Date
): Promise<void> {
  const gh = plan.github;
  const ghProject = plan.projects.find(p => p.slug === gh.projectKey)!;
  await tx.githubInstallation.create({
    data: {
      id: gh.installationId,
      githubInstallationId: 900000001n,
      teamId: plan.team.id,
      githubAccountId: 900000002n,
      accountLogin: gh.accountLogin,
      accountType: 'Organization',
      repositorySelection: 'selected',
      permissions: { contents: 'read', metadata: 'read' },
      boundById: adminId,
      workflowScanEnabledAt: new Date(now.getTime() - 24 * 60 * 60 * 1000),
    },
  });
  await tx.githubRepository.create({
    data: {
      id: gh.repositoryId,
      installationId: gh.installationId,
      githubRepositoryId: 900000003n,
      fullName: gh.fullName,
      private: true,
      defaultBranch: 'main',
      enabled: true,
      projectId: ghProject.id,
      syncStatus: 'ok',
      workflowScanStatus: 'ok',
      lastSyncedAt: ghProject.headLastSeenAt,
      lastWorkflowScanAt: ghProject.headLastSeenAt,
      checkedLockfile: 'package-lock.json',
    },
  });
  for (const w of gh.workflowFindings)
    await tx.workflowFinding.create({
      data: {
        id: w.id,
        projectId: ghProject.id,
        key: w.key,
        rule: w.rule,
        severity: w.severity,
        path: w.path,
        job: w.job,
        step: w.step,
        line: w.line,
        subject: w.subject,
        firstSeenAt: w.openedAt,
        openedAt: w.openedAt,
        lastSeenAt: ghProject.headLastSeenAt,
        baseline: w.baseline,
      },
    });
}

/** The invented news source and items, the vendor catalogue, the team's vendors, the incidents and their notices. */
async function writeVendors(
  tx: Tx,
  plan: DemoPlan,
  accounts: Accounts,
  now: Date
): Promise<void> {
  const { adminId, teammateId } = accounts;
  // The sample news hangs off an invented source that is never fetched (inactive, a URL that cannot resolve)
  await tx.securityNewsSource.create({
    data: {
      id: plan.news.sourceId,
      name: plan.news.sourceName,
      type: 'RSS',
      url: 'https://example.invalid/feed',
      isActive: false,
      registeredAt: now,
    },
  });
  for (const n of plan.news.items)
    await tx.securityNews.create({
      data: {
        id: n.id,
        sourceId: plan.news.sourceId,
        externalId: n.externalId,
        title: n.title,
        publishedAt: n.publishedAt,
        url: n.url,
      },
    });
  const vendorId = new Map<string, string>();
  for (const v of plan.vendors) {
    vendorId.set(v.slug, v.id);
    await tx.saasVendor.create({
      data: {
        id: v.id,
        slug: v.slug,
        displayName: v.displayName,
        aliases: v.aliases,
        domains: v.domains,
        sources: [],
        revokePlaybook: v.revokePlaybook,
      },
    });
    if (v.chosen)
      await tx.teamVendor.create({
        data: { teamId: plan.team.id, vendorId: v.id, addedById: adminId },
      });
  }
  for (const i of plan.incidents) {
    await tx.vendorIncident.create({
      data: {
        id: i.id,
        vendorId: vendorId.get(i.vendorSlug)!,
        sourceKind: i.sourceKind,
        sourceKey: i.sourceKey,
        sourceUrl: i.sourceUrl,
        newsId: i.newsId,
        title: i.title,
        publishedAt: i.publishedAt,
        confidence: i.confidence,
      },
    });
    await tx.teamIncidentNotice.create({
      data: {
        id: i.noticeId,
        teamId: plan.team.id,
        incidentId: i.id,
        notifiedAt: i.notifiedAt,
        acknowledgedAt: i.acknowledgedAt,
        acknowledgedById: i.acknowledgedAt ? teammateId : null,
      },
    });
  }
}

export async function write(tx: Tx, plan: DemoPlan, now: Date): Promise<void> {
  const accounts = await writeAccounts(tx, plan);
  await writeAdvisories(tx, plan);
  await writeProjects(tx, plan, accounts);
  await writeGithub(tx, plan, accounts.adminId, now);
  await writeVendors(tx, plan, accounts, now);
}

export type LoadResult =
  | { result: 'loaded' | 'refreshed' }
  | { result: 'refused'; reason: string; hadDemo: boolean };

/**
 * One transaction's worth of decision and work: the same language already loaded moves the clock on; otherwise, when the
 * database holds nothing but the demo, the demo's rows are replaced; anything else is refused before a write.
 */
export async function applyDemo(
  tx: Tx,
  input: {
    locale: DemoLocale;
    now: Date;
    env: Readonly<Record<string, string | undefined>>;
    currentDatabase: string;
  }
): Promise<LoadResult> {
  const plan = buildDemoPlan(input.locale, input.now);
  const existing = await tx.team.findUnique({
    where: { slug: DEMO_TEAM_SLUG },
    select: { description: true },
  });
  if (existing && existing.description === demoTeamDescription(input.locale)) {
    await refreshClock(tx, plan);
    return { result: 'refreshed' };
  }
  const reason = demoSeedRefusal({
    env: input.env,
    currentDatabase: input.currentDatabase,
    teamSlugs: (await tx.team.findMany({ select: { slug: true } })).map(
      t => t.slug
    ),
    userEmails: (await tx.user.findMany({ select: { email: true } })).map(
      u => u.email
    ),
  });
  if (reason) return { result: 'refused', reason, hadDemo: existing !== null };
  await purge(tx, plan);
  await write(tx, plan, input.now);
  return { result: 'loaded' };
}

async function main(): Promise<void> {
  assertNotProduction('scripts/demo/seed-demo.ts');
  const localeRaw = process.env['CEVIORA_DEMO_LOCALE'] ?? 'en';
  if (!isDemoLocale(localeRaw)) fail('CEVIORA_DEMO_LOCALE must be en or ja');
  const target = demoDatabaseTarget(process.env['DATABASE_URL']);
  // Before any connection: the mark and the URL
  const early = demoSeedRefusal({
    env: process.env,
    currentDatabase: target?.database ?? '',
  });
  if (early) fail(early);

  const db = createPrismaClient();
  try {
    const [{ current_database: current }] = await db.$queryRaw<
      { current_database: string }[]
    >`SELECT current_database()`;
    if (current !== DEMO_DATABASE)
      fail('the connected database is not the demo database');
    const outcome = await db.$transaction(
      tx =>
        applyDemo(tx, {
          locale: localeRaw,
          now: new Date(),
          env: process.env,
          currentDatabase: current,
        }),
      { timeout: 120_000, maxWait: 30_000 }
    );
    if (outcome.result === 'refused')
      fail(
        outcome.hadDemo
          ? `${outcome.reason} (to change the language of the demo, run ./ceviora demo --reset first)`
          : outcome.reason
      );
    say(
      outcome.result === 'refreshed'
        ? 'the demo data is already loaded; only its clock was moved on'
        : `loaded (${localeRaw})`
    );
  } finally {
    await db.$disconnect().catch(() => undefined);
  }
}

/* v8 ignore next 4 -- the entry point when run with tsx; the guard and the plan are what the tests call */
if (process.argv[1]?.endsWith('seed-demo.ts'))
  main().catch((error: unknown) => {
    // the kind of the failure only: a driver message can quote a statement
    const code = errorCode(error);
    console.error(
      `demo seed: failed${code ? ` (${code})` : ''}; the demo database was not changed`
    );
    process.exit(1);
  });
