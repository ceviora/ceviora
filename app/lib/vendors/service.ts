/**
 * SaaS vendor inventory (ADR-0024 pillar 2).
 *
 * - The catalog (`saas_vendors`, `vendor_incidents`) is shared by every team. Reading needs an active membership in at
 *   least one team; writing needs the global role SUPER_ADMIN (a team OWNER / ADMIN and a global ADMIN cannot).
 * - A team's inventory and notices are always scoped by the `teamId` of a team the caller is an active member of. "Not a
 *   member" and "no such team / notice" are one outcome (`null`), so nothing tells another team's data from a missing one.
 * - Every write is audited in the same transaction.
 * - `sources` is not returned in a view for a team (it is for the fetcher). Only the SUPER_ADMIN editor's view
 *   (`listCatalogForAdmin`) returns it; `revokePlaybook` is returned only when it passes its schema.
 */
import { readNewsFeeds } from '@/app/lib/news/feed-metrics';
import { vendorIncidentFlags } from './flags';
import { Prisma } from '@/lib/generated/prisma/client';
import {
  activeRole,
  isManagerRole,
  recordAudit,
  recordAudits,
  type AuditContext,
  type Db,
} from '@/app/lib/supply-chain/management';
import { WORKFLOW_SCAN_VERSION } from '@/app/lib/github-app/workflow-scan';
import { dismissOnRemoval } from '@/app/lib/github/vendor-candidates';
import { hiddenFromTeamWhere, suspectedIncidentCutoff } from './retention';
import {
  parseDomains,
  parseRevokePlaybook,
  parseVendorSources,
  type PlaybookStep,
  type VendorSource,
} from './schemas';
import {
  CreateVendorSchema,
  ManualIncidentSchema,
  UpdateVendorSchema,
  mergeVendorFields,
  safeHttpsUrl,
} from './api-schemas';
import {
  BUILTIN_VENDORS,
  builtinStepJa,
  type BuiltinVendor,
} from './builtin-catalog';
import type { z } from 'zod';

export const SUPER_ADMIN_ROLE = 'SUPER_ADMIN';
export const isSuperAdmin = (role: string): boolean =>
  role === SUPER_ADMIN_ROLE;

export const INCIDENT_LIMIT = 100;

const VENDOR_SELECT = {
  id: true,
  slug: true,
  displayName: true,
  aliases: true,
  domains: true,
  revokePlaybook: true,
} as const;

interface VendorRow {
  id: string;
  slug: string;
  displayName: string;
  aliases: string[];
  domains: string[];
  revokePlaybook: Prisma.JsonValue;
}

export interface VendorView {
  id: string;
  slug: string;
  displayName: string;
  aliases: string[];
  domains: string[];
  /** `textJa`: the Japanese of a step that is still the built-in English text (an edited step has none) */
  revokePlaybook: {
    text: string;
    url?: string | undefined;
    textJa?: string | undefined;
  }[];
}

/** The steps as the reader of `schemas.ts` accepts them; a playbook that does not parse is not shown (fail-closed). */
const playbookOf = (row: VendorRow): VendorView['revokePlaybook'] => {
  const parsed = parseRevokePlaybook(row.revokePlaybook, row.domains);
  if (!parsed.ok) return [];
  return parsed.value.map(step => {
    const textJa = builtinStepJa(step.text);
    return textJa ? { ...step, textJa } : step;
  });
};

/** The public shape of a vendor. There is no `sources` here by construction. */
export const toVendorView = (row: VendorRow): VendorView => ({
  id: row.id,
  slug: row.slug,
  displayName: row.displayName,
  aliases: row.aliases,
  domains: row.domains,
  revokePlaybook: playbookOf(row),
});

export interface AdminVendorView {
  id: string;
  slug: string;
  displayName: string;
  aliases: string[];
  domains: string[];
  /** False when a stored domain is not a plain hostname (then `sources` and `revokePlaybook` are null too). */
  domainsValid: boolean;
  /** Null when the stored value does not pass `schemas.ts` (fail-closed: the editor must send a corrected one). */
  sources: VendorSource[] | null;
  revokePlaybook: PlaybookStep[] | null;
  updatedAt: string;
}

/** The whole catalog for the SUPER_ADMIN editor: every column a form needs, the Json ones only when they parse. */
export async function listCatalogForAdmin(
  db: Pick<Db, 'saasVendor'>
): Promise<AdminVendorView[]> {
  const rows = await db.saasVendor.findMany({
    select: {
      id: true,
      slug: true,
      displayName: true,
      aliases: true,
      domains: true,
      sources: true,
      revokePlaybook: true,
      updatedAt: true,
    },
    orderBy: [{ displayName: 'asc' }, { id: 'asc' }],
  });
  return rows.map(row => {
    const sources = parseVendorSources(row.sources, row.domains);
    const playbook = parseRevokePlaybook(row.revokePlaybook, row.domains);
    return {
      id: row.id,
      slug: row.slug,
      displayName: row.displayName,
      aliases: row.aliases,
      domains: row.domains,
      domainsValid: parseDomains(row.domains) !== null,
      sources: sources.ok ? sources.value : null,
      revokePlaybook: playbook.ok ? playbook.value : null,
      updatedAt: row.updatedAt.toISOString(),
    };
  });
}

/** True when the user is an active member of at least one active team. */
export async function hasAnyTeam(db: Db, userId: string): Promise<boolean> {
  const member = await db.teamMember.findFirst({
    where: {
      userId,
      leftAt: null,
      team: { deletedAt: null, isActive: true },
    },
    select: { id: true },
  });
  return member !== null;
}

/** The catalog, or null when the caller belongs to no team. */
export async function listCatalog(
  db: Db,
  userId: string
): Promise<VendorView[] | null> {
  if (!(await hasAnyTeam(db, userId))) return null;
  const rows = await db.saasVendor.findMany({
    select: VENDOR_SELECT,
    orderBy: [{ displayName: 'asc' }, { id: 'asc' }],
  });
  return rows.map(toVendorView);
}

export interface TeamVendorView {
  vendor: VendorView;
  addedAt: Date;
}

/** The inventory of a team (members only; deleted rows are not listed). */
export async function listTeamVendors(
  db: Db,
  userId: string,
  teamId: string
): Promise<{ role: string; vendors: TeamVendorView[] } | null> {
  const role = await activeRole(db, userId, teamId);
  if (!role) return null;
  const rows = await db.teamVendor.findMany({
    where: { teamId, deletedAt: null },
    select: { createdAt: true, vendor: { select: VENDOR_SELECT } },
    // Vendors added together have one `createdAt`: they are listed by name
    orderBy: [
      { createdAt: 'asc' },
      { vendor: { displayName: 'asc' } },
      { id: 'asc' },
    ],
  });
  return {
    role,
    vendors: rows.map(r => ({
      vendor: toVendorView(r.vendor),
      addedAt: r.createdAt,
    })),
  };
}

/** `addTeamVendors` with one vendor. Adding one that is in the inventory already changes nothing and is "ok". */
export async function addTeamVendor(
  db: Db,
  userId: string,
  teamId: string,
  vendorId: string,
  audit: AuditContext
): Promise<'ok' | 'not-found'> {
  const added = await addTeamVendors(db, userId, teamId, [vendorId], audit);
  return added === 'not-found' ? added : 'ok';
}

/**
 * Adds several vendors at once, all or none (call it in a transaction): one id that is not in the catalog is "not found"
 * for the whole request. Answers how many were added or restored; one that is already in the inventory is left as it is.
 * The number of statements does not depend on the number of vendors.
 */
export async function addTeamVendors(
  db: Db,
  userId: string,
  teamId: string,
  vendorIds: readonly string[],
  audit: AuditContext
): Promise<number | 'not-found'> {
  const role = await activeRole(db, userId, teamId);
  if (!role || !isManagerRole(role)) return 'not-found';
  // One order for every request: two at the same time never wait for each other's rows in a circle
  const ids = [...new Set(vendorIds)].sort();
  const vendors = await db.saasVendor.findMany({
    where: { id: { in: ids } },
    select: { id: true, slug: true },
  });
  if (vendors.length !== ids.length) return 'not-found';
  const now = new Date();
  const created = await db.teamVendor.createManyAndReturn({
    data: ids.map(vendorId => ({
      teamId,
      vendorId,
      addedById: userId,
      createdAt: now,
    })),
    skipDuplicates: true,
    select: { vendorId: true },
  });
  // An UPDATE locks rows in the order of its plan, so the rows to restore are locked in the same order first, and only
  // those are updated: one that is removed after the lock was taken belongs to a later request, and waiting for it here
  // could close a circle
  const locked = await db.$queryRaw<{ id: string }[]>`
    SELECT id FROM team_vendors
    WHERE "teamId" = ${teamId} AND "vendorId" IN (${Prisma.join(ids)})
      AND "deletedAt" IS NOT NULL
    ORDER BY "vendorId"
    FOR UPDATE`;
  const restored = await db.teamVendor.updateManyAndReturn({
    where: { id: { in: locked.map(r => r.id) }, deletedAt: { not: null } },
    data: { deletedAt: null, addedById: userId, createdAt: now },
    select: { vendorId: true },
  });
  const slugs = new Map(vendors.map(v => [v.id, v.slug]));
  const changed = [...created, ...restored].map(r => r.vendorId);
  await recordAudits(
    db,
    audit,
    'vendor.team.add',
    'team_vendor',
    changed.map(vendorId => ({
      resourceId: `${teamId}:${vendorId}`,
      details: { teamId, vendorId, slug: slugs.get(vendorId)! },
    }))
  );
  return changed.length;
}

/**
 * Soft delete (OWNER / ADMIN). Removing a vendor that is not in the inventory is "not found". The same transaction
 * records a dismissal of the repository-found candidate (ADR-0028 section 3).
 */
export async function removeTeamVendor(
  db: Db,
  userId: string,
  teamId: string,
  vendorId: string,
  audit: AuditContext,
  now: Date
): Promise<'ok' | 'not-found'> {
  const role = await activeRole(db, userId, teamId);
  if (!role || !isManagerRole(role)) return 'not-found';
  const { count } = await db.teamVendor.updateMany({
    where: { teamId, vendorId, deletedAt: null },
    data: { deletedAt: now },
  });
  if (count === 0) return 'not-found';
  // The vendor must not come back as a candidate found in a repository right after the team took it out
  await dismissOnRemoval(db, teamId, vendorId, now);
  await recordAudit(
    db,
    audit,
    'vendor.team.remove',
    'team_vendor',
    `${teamId}:${vendorId}`,
    { teamId, vendorId }
  );
  return 'ok';
}

export interface IncidentView {
  id: string;
  title: string;
  sourceUrl: string | null;
  publishedAt: Date;
  confidence: 'confirmed' | 'suspected';
  vendor: VendorView;
  notice: {
    id: string;
    notifiedAt: Date | null;
    acknowledgedAt: Date | null;
  } | null;
}

/**
 * The incidents of the vendors a team uses, with the team's own notice (delivery / response state). Incidents the team
 * already has a notice for stay listed after the vendor is removed. `sourceUrl` is null unless it is https. A suspected
 * news incident past the retention period (365 days) is listed only for a team that acknowledged it (retention.ts).
 * Whether the list was cut at INCIDENT_LIMIT is `truncated` (newest first, so the oldest are the ones left out).
 */
export async function listTeamIncidents(
  db: Db,
  userId: string,
  teamId: string,
  now: Date = new Date()
): Promise<{ incidents: IncidentView[]; truncated: boolean } | null> {
  if (!(await activeRole(db, userId, teamId))) return null;
  const rows = await db.vendorIncident.findMany({
    where: {
      OR: [
        { vendor: { teams: { some: { teamId, deletedAt: null } } } },
        { notices: { some: { teamId } } },
      ],
      // a suspected news incident older than the retention is shown only to a team that acknowledged it
      NOT: hiddenFromTeamWhere(teamId, suspectedIncidentCutoff(now)),
    },
    select: {
      id: true,
      title: true,
      sourceUrl: true,
      publishedAt: true,
      confidence: true,
      vendor: { select: VENDOR_SELECT },
      notices: {
        where: { teamId },
        select: { id: true, notifiedAt: true, acknowledgedAt: true },
        take: 1,
      },
    },
    orderBy: [{ publishedAt: 'desc' }, { id: 'asc' }],
    take: INCIDENT_LIMIT + 1,
  });
  return {
    truncated: rows.length > INCIDENT_LIMIT,
    incidents: rows.slice(0, INCIDENT_LIMIT).map(r => ({
      id: r.id,
      title: r.title,
      sourceUrl: safeHttpsUrl(r.sourceUrl) ? r.sourceUrl : null,
      publishedAt: r.publishedAt,
      confidence: r.confidence,
      vendor: toVendorView(r.vendor),
      notice: r.notices[0] ?? null,
    })),
  };
}

export const OPEN_INCIDENT_LIMIT = 200;

/** Whether a registered news feed was read lately. News covers every vendor; a fresh environment has no feed. */
async function newsRead(db: Db, now: Date): Promise<boolean> {
  const feed = await db.securityNewsSource.findFirst({
    where: readNewsFeeds(now),
    select: { id: true },
  });
  return feed !== null;
}

async function catalogHasFeed(db: Db): Promise<boolean> {
  const vendor = await db.saasVendor.findFirst({
    where: { sources: { not: [] } },
    select: { id: true },
  });
  return vendor !== null;
}

/**
 * Whether the vendor job has anything to read: a news feed that was read lately, or (with the fetch on) a feed of any
 * vendor in the catalog. The built-in catalog has no feeds. It does not say that the feeds of the vendors answer.
 */
export async function vendorSourceExists(
  db: Db,
  fetchOn: boolean,
  now: Date = new Date()
): Promise<boolean> {
  return (await newsRead(db, now)) || (fetchOn && (await catalogHasFeed(db)));
}

/**
 * What the screens say when breaches are not looked for at every vendor of the team: `watchOff`, with `noVendors` for a
 * team that uses none now (one it removed does not count). Without news, a vendor that has no feed of its own is not
 * watched, and one such vendor is enough. Empty otherwise; the feed of a vendor counts
 * as soon as it is set, whether or not it answers. The caller has checked the membership.
 */
export async function vendorWatchState(
  db: Db,
  teamId: string,
  now: Date = new Date()
): Promise<{ watchOff?: true; noVendors?: true }> {
  const flags = vendorIncidentFlags();
  if (flags.job && (await newsRead(db, now))) return {};
  const inUse = { teamId, deletedAt: null };
  const used = await db.teamVendor.findFirst({
    where: inUse,
    select: { id: true },
  });
  if (flags.job && flags.fetch) {
    const unwatched = used
      ? await db.teamVendor.findFirst({
          where: { ...inUse, vendor: { sources: { equals: [] } } },
          select: { id: true },
        })
      : null;
    if (used ? !unwatched : await catalogHasFeed(db)) return {};
  }
  return { watchOff: true, ...(used ? {} : { noVendors: true as const }) };
}

/**
 * The incidents the team still has to act on: the team's notices nobody acknowledged, whatever their age, newest
 * first (the inbox; TPA-1). Unlike listTeamIncidents, the filter is in the query, so an old open notice is not pushed
 * out by newer incidents. `truncated` when more than OPEN_INCIDENT_LIMIT are open.
 */
export async function listTeamOpenIncidents(
  db: Db,
  userId: string,
  teamId: string,
  now: Date = new Date()
): Promise<{ incidents: IncidentView[]; truncated: boolean } | null> {
  if (!(await activeRole(db, userId, teamId))) return null;
  const notices = await db.teamIncidentNotice.findMany({
    where: {
      teamId,
      acknowledgedAt: null,
      // an open notice of a suspected news incident past the retention is not shown (it is about to be deleted)
      incident: {
        NOT: hiddenFromTeamWhere(teamId, suspectedIncidentCutoff(now)),
      },
    },
    select: {
      id: true,
      notifiedAt: true,
      acknowledgedAt: true,
      incident: {
        select: {
          id: true,
          title: true,
          sourceUrl: true,
          publishedAt: true,
          confidence: true,
          vendor: { select: VENDOR_SELECT },
        },
      },
    },
    orderBy: [{ incident: { publishedAt: 'desc' } }, { id: 'asc' }],
    take: OPEN_INCIDENT_LIMIT + 1,
  });
  return {
    truncated: notices.length > OPEN_INCIDENT_LIMIT,
    incidents: notices.slice(0, OPEN_INCIDENT_LIMIT).map(n => ({
      id: n.incident.id,
      title: n.incident.title,
      sourceUrl: safeHttpsUrl(n.incident.sourceUrl)
        ? n.incident.sourceUrl
        : null,
      publishedAt: n.incident.publishedAt,
      confidence: n.incident.confidence,
      vendor: toVendorView(n.incident.vendor),
      notice: {
        id: n.id,
        notifiedAt: n.notifiedAt,
        acknowledgedAt: n.acknowledgedAt,
      },
    })),
  };
}

/**
 * Marks a notice of the caller's team as acknowledged by the caller. The team is part of the update's condition, so a
 * notice id of another team matches nothing (SEC-8). Acknowledging again keeps the first acknowledgement.
 */
export async function acknowledgeNotice(
  db: Db,
  userId: string,
  teamId: string,
  noticeId: string,
  audit: AuditContext,
  now: Date
): Promise<'ok' | 'not-found'> {
  // The acknowledger must be an active member of this team
  if (!(await activeRole(db, userId, teamId))) return 'not-found';
  const { count } = await db.teamIncidentNotice.updateMany({
    where: { id: noticeId, teamId, acknowledgedAt: null },
    data: { acknowledgedAt: now, acknowledgedById: userId },
  });
  if (count === 0) {
    const exists = await db.teamIncidentNotice.findFirst({
      where: { id: noticeId, teamId },
      select: { id: true },
    });
    return exists ? 'ok' : 'not-found';
  }
  await recordAudit(
    db,
    audit,
    'vendor.notice.acknowledge',
    'team_incident_notice',
    noticeId,
    { teamId, noticeId }
  );
  return 'ok';
}

// ---- Catalog writes (global SUPER_ADMIN only; the route checks the role) ----

/** The parsed lists are plain JSON (strings only); their interfaces lack the index signature Prisma's Json input wants. */
function asJson(value: readonly object[]): Prisma.InputJsonValue {
  return value as unknown as Prisma.InputJsonValue;
}

/** After a vendor was added to the catalog: the next sync of each enabled repository makes its hints again. */
async function remakeHints(db: Db): Promise<void> {
  // The hints of a repository are made only for slugs in the catalog, and the sync skips the parse and the check of a
  // repository whose lockfile and `.github` did not change (or whose incomplete check is recent). A null lockfile column
  // never matches, a null input is never current and a null time ends the incomplete skip (its input and version stay),
  // so the next sync of each enabled repository makes the hints again, with the new vendor in the catalog. The input of a
  // row under an older version stays: that row is read again anyway, and the first check under the new version needs
  // the stored input to tell an unchanged input (baseline) from a changed one. The first statement has no condition on
  // the columns: an UPDATE judges the old version of a row it can see and skips a row that does not match without waiting
  // for its lock, so a sync that is writing hints without it would slip past the reset. Taking every enabled
  // row waits for that sync's commit, and the second statement (READ COMMITTED) then sees what it wrote.
  await db.githubRepository.updateMany({
    where: { enabled: true },
    data: { lastHintLockfileSha: null, workflowIncompleteAt: null },
  });
  await db.githubRepository.updateMany({
    where: {
      enabled: true,
      workflowScanVersion: WORKFLOW_SCAN_VERSION,
      workflowInputSha: { not: null },
    },
    data: { workflowInputSha: null },
  });
}

export async function createVendor(
  db: Db,
  input: z.infer<typeof CreateVendorSchema>,
  audit: AuditContext
): Promise<VendorView> {
  const row = await db.saasVendor.create({
    data: {
      ...input,
      sources: asJson(input.sources),
      revokePlaybook: asJson(input.revokePlaybook),
    },
    select: VENDOR_SELECT,
  });
  await remakeHints(db);
  await recordAudit(db, audit, 'vendor.catalog.create', 'saas_vendor', row.id, {
    vendorId: row.id,
    slug: row.slug,
  });
  return toVendorView(row);
}

const lower = (values: readonly string[]) => values.map(v => v.toLowerCase());

/**
 * What POST .../builtin would do: `missing` is added; `similar` is not, because the operator registered what looks like
 * the same product under another slug (a name, an alias or a domain in common). Two entries of one product would give
 * its teams every incident twice, and an entry cannot be deleted.
 */
export async function planBuiltinVendors(db: Pick<Db, 'saasVendor'>): Promise<{
  missing: BuiltinVendor[];
  similar: BuiltinVendor[];
}> {
  const rows = await db.saasVendor.findMany({
    select: { slug: true, displayName: true, aliases: true, domains: true },
  });
  const slugs = new Set(rows.map(r => r.slug));
  const builtin = new Set(BUILTIN_VENDORS.map(v => v.slug));
  const own = rows.filter(r => !builtin.has(r.slug));
  const names = new Set(own.flatMap(r => lower([r.displayName, ...r.aliases])));
  const domains = new Set(own.flatMap(r => lower(r.domains)));
  const absent = BUILTIN_VENDORS.filter(v => !slugs.has(v.slug));
  const isSimilar = (v: BuiltinVendor) =>
    lower([v.displayName, ...v.aliases]).some(n => names.has(n)) ||
    lower(v.domains).some(d => domains.has(d));
  return {
    missing: absent.filter(v => !isSimilar(v)),
    similar: absent.filter(isSimilar),
  };
}

/** Adds the built-in vendors that are missing (planBuiltinVendors) and answers how many. An existing entry is never changed. */
export async function addBuiltinVendors(
  db: Db,
  audit: AuditContext
): Promise<number> {
  const { missing } = await planBuiltinVendors(db);
  if (missing.length === 0) return 0;
  const rows = await db.saasVendor.createManyAndReturn({
    data: missing.map(v => ({
      slug: v.slug,
      displayName: v.displayName,
      aliases: [...v.aliases],
      domains: [...v.domains],
      sources: [],
      revokePlaybook: v.steps.map(({ text, url }) => ({ text, url })),
    })),
    skipDuplicates: true,
    select: { id: true, slug: true },
  });
  if (rows.length === 0) return 0;
  await remakeHints(db);
  for (const row of rows)
    await recordAudit(
      db,
      audit,
      'vendor.catalog.create',
      'saas_vendor',
      row.id,
      { vendorId: row.id, slug: row.slug, builtin: true }
    );
  return rows.length;
}

/** `invalid`: the merged domains / sources / playbook break the host rule. */
export async function updateVendor(
  db: Db,
  input: z.infer<typeof UpdateVendorSchema>,
  audit: AuditContext
): Promise<{ vendor: VendorView } | 'not-found' | 'invalid'> {
  const { vendorId, ...changes } = input;
  // Serializes updates of one vendor: the merge below reads the stored row, so two concurrent patches (one changing
  // `domains`, one changing `sources`) must not both validate against the old row
  const locked = await db.$queryRaw<{ id: string }[]>`
    SELECT id FROM saas_vendors WHERE id = ${vendorId} FOR UPDATE`;
  if (locked.length !== 1) return 'not-found';
  const current = await db.saasVendor.findUnique({
    where: { id: vendorId },
    select: { ...VENDOR_SELECT, sources: true },
  });
  if (!current) return 'not-found';
  // Validated as a whole by the same functions the readers use. A stored `sources` / `revokePlaybook` that does not
  // parse against the final domains is not carried over: the caller must send a corrected one (400 otherwise).
  const merged = mergeVendorFields(current, changes);
  if (!merged.ok) return 'invalid';
  const row = await db.saasVendor.update({
    where: { id: vendorId },
    data: {
      ...(changes.displayName !== undefined && {
        displayName: changes.displayName,
      }),
      ...(changes.aliases !== undefined && { aliases: merged.value.aliases }),
      ...(changes.domains !== undefined && { domains: merged.value.domains }),
      ...(changes.sources !== undefined && {
        sources: asJson(merged.value.sources),
      }),
      ...(changes.revokePlaybook !== undefined && {
        revokePlaybook: asJson(merged.value.revokePlaybook),
      }),
    },
    select: VENDOR_SELECT,
  });
  await recordAudit(
    db,
    audit,
    'vendor.catalog.update',
    'saas_vendor',
    vendorId,
    {
      vendorId,
      fields: Object.keys(changes),
    }
  );
  return { vendor: toVendorView(row) };
}

/**
 * A manual incident. Only `suspected` is accepted for now: a manual `confirmed` notifies every team by Email, and
 * whether it needs a second approver or a delay is not decided (ADR-0024, waiting for the User).
 */
export async function createManualIncident(
  db: Db,
  input: z.infer<typeof ManualIncidentSchema>,
  audit: AuditContext
): Promise<{ id: string } | 'not-found' | 'confirmed-not-allowed'> {
  if (input.confidence !== 'suspected') return 'confirmed-not-allowed';
  const vendor = await db.saasVendor.findUnique({
    where: { id: input.vendorId },
    select: { id: true },
  });
  if (!vendor) return 'not-found';
  const row = await db.vendorIncident.create({
    data: {
      vendorId: input.vendorId,
      sourceKind: 'manual',
      sourceKey: `manual-${crypto.randomUUID()}`,
      sourceUrl: input.sourceUrl,
      title: input.title,
      publishedAt: new Date(input.publishedAt),
      confidence: 'suspected',
    },
    select: { id: true },
  });
  await recordAudit(
    db,
    audit,
    'vendor.incident.create',
    'vendor_incident',
    row.id,
    {
      incidentId: row.id,
      vendorId: input.vendorId,
      confidence: 'suspected',
    }
  );
  return row;
}
