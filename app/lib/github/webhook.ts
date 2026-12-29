/**
 * The GitHub App webhook (ADR-0026 §3 / §5). A webhook is a hint, never the truth: this module verifies the
 * signature, drops duplicates, and writes a mark in the database for the worker to pick up. It holds no App key and
 * calls no queue, and the payload is not stored (commit authors, e-mails and pushers are never read).
 *
 * The mark for every installation-level hint (installation_repositories, installation unsuspend / deleted /
 * suspend / anything else about an installation) is `repositoriesSyncRequestedAt`. The worker, when it picks that
 * mark up, must confirm the installation's state with the App's JWT (`GET /app/installations/{id}`) and reflect
 * removal and suspension itself; the web side never sets `removedAt` or `suspendedAt` from a webhook.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { PrismaClient } from '@/lib/generated/prisma/client';
import { GithubIdSchema } from './schemas';

export const WEBHOOK_MAX_BYTES = 5 * 1024 * 1024;

const SIGNATURE_256 = /^sha256=([0-9a-f]{64})$/;
/** A delivery id is a GUID; the bounds only keep junk out of the dedupe key. */
export const DELIVERY_ID = /^[A-Za-z0-9-]{8,64}$/;
const EVENT_NAME = /^[a-z_]{1,64}$/;
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const ZERO_SHA = /^0+$/;

export const isEventName = (value: string | null): value is string =>
  value !== null && EVENT_NAME.test(value);

/**
 * True when `header` is a valid `sha256=` HMAC of `body` under any of `secrets`. Only X-Hub-Signature-256 is
 * accepted (the caller never passes the sha1 header). Every secret is tried and compared in constant time, with no
 * early exit, so the time does not say which secret matched.
 */
export function verifySignature(
  body: Buffer,
  header: string | null,
  secrets: readonly string[]
): boolean {
  const match = SIGNATURE_256.exec(header ?? '');
  if (!match || secrets.length === 0) return false;
  const given = Buffer.from(match[1]!, 'hex');
  let ok = false;
  for (const secret of secrets) {
    const expected = createHmac('sha256', secret).update(body).digest();
    if (timingSafeEqual(expected, given)) ok = true;
  }
  return ok;
}

const InstallationRef = z.object({
  installation: z.object({ id: GithubIdSchema }),
});
const PushSchema = z.object({
  ref: z.string().max(512),
  after: z.string().max(64),
  repository: z.object({ id: GithubIdSchema }),
  installation: z.object({ id: GithubIdSchema }),
});
const ActionSchema = z.object({ action: z.string().max(64).optional() });

export type WebhookOutcome =
  | 'ignored'
  | 'push-marked'
  | 'push-ignored'
  | 'installation-marked'
  | 'installation-unknown'
  | 'invalid-payload';

/**
 * Applies one verified delivery. `payload` is the parsed JSON; nothing of it is kept. Returns what was done (for the
 * log line and the tests); it never throws for a payload that does not fit.
 */
export async function applyWebhook(
  db: PrismaClient,
  event: string,
  payload: unknown,
  now: Date
): Promise<WebhookOutcome> {
  if (event === 'push') return applyPush(db, payload, now);
  if (event === 'installation_repositories')
    return markInstallation(db, payload, now);
  if (event === 'installation') {
    // created / new_permissions_accepted carry nothing the worker needs; unsuspend, suspend and deleted are hints it
    // must confirm with the App's JWT before it changes any state
    const action = ActionSchema.safeParse(payload);
    const name = action.success ? action.data.action : undefined;
    if (name === 'unsuspend' || name === 'suspend' || name === 'deleted')
      return markInstallation(db, payload, now);
    return 'ignored';
  }
  return 'ignored';
}

async function markInstallation(
  db: PrismaClient,
  payload: unknown,
  now: Date
): Promise<WebhookOutcome> {
  const parsed = InstallationRef.safeParse(payload);
  if (!parsed.success) return 'invalid-payload';
  const result = await db.githubInstallation.updateMany({
    where: {
      githubInstallationId: BigInt(parsed.data.installation.id),
      removedAt: null,
    },
    data: { repositoriesSyncRequestedAt: now },
  });
  return result.count > 0 ? 'installation-marked' : 'installation-unknown';
}

async function applyPush(
  db: PrismaClient,
  payload: unknown,
  now: Date
): Promise<WebhookOutcome> {
  const parsed = PushSchema.safeParse(payload);
  if (!parsed.success) return 'invalid-payload';
  const { ref, after, repository, installation } = parsed.data;
  if (!SHA.test(after) || ZERO_SHA.test(after)) return 'push-ignored';
  // The repository must be a row of this very installation (not just any repository with that id), and the
  // installation must be bound, live and in a usable team
  const repo = await db.githubRepository.findFirst({
    where: {
      githubRepositoryId: BigInt(repository.id),
      enabled: true,
      installation: {
        githubInstallationId: BigInt(installation.id),
        removedAt: null,
        suspendedAt: null,
        team: { deletedAt: null, isActive: true },
      },
    },
    select: { id: true, defaultBranch: true },
  });
  if (!repo || ref !== `refs/heads/${repo.defaultBranch}`)
    return 'push-ignored';
  await db.githubRepository.update({
    where: { id: repo.id },
    data: { syncRequestedAt: now, requestedSha: after },
  });
  return 'push-marked';
}
