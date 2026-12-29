/** What the sync functions need, injected so a test can pass a fake GitHub, a fixed clock and a fixed key. */
import type { PrismaClient } from '@/lib/generated/prisma/client';
import type { AppJwtSigner } from './app-jwt';
import { createAppJwt } from './app-jwt';
import type { GithubClient } from './client';
import type { RateLimitGate } from './rate-limit';
import type { runCheck } from '@/app/lib/supply-chain/check-service';

export interface SyncDeps {
  db: PrismaClient;
  client: GithubClient;
  signer: AppJwtSigner;
  appId: string;
  now: () => Date;
  /** The dependency check (`runCheck`); a test can pass a stand-in. */
  check: typeof runCheck;
  staleAfterMs?: number;
  /** GitHub's limits, and installations that look gone (one per process). */
  gate: RateLimitGate;
  /** The whole sync of one repository; SYNC_DEADLINE_MS when absent. */
  deadlineMs?: number;
  /** How often the advisory lock's transaction is touched (LOCK_KEEPALIVE_MS when absent). */
  lockKeepAliveMs?: number;
  /**
   * GITHUB_APP_WORKFLOW_SCAN_ENABLED (ADR-0028): the workflow check runs for installations that turned it on. Off (or
   * absent), the sync is stage 1's.
   */
  workflowScan?: boolean;
  /**
   * GITHUB_APP_POLL_INTERVAL_MS (ADR-0026 section 3): when 1 or more, a tick marks the repositories not checked for this
   * long. Off (0 or absent), nothing is marked.
   */
  pollIntervalMs?: number;
  /**
   * The ecosystems the OSV sync mirrors (`osvSyncEcosystems()`, read once at the worker's startup): the lockfiles of
   * the others are not read (ADR-0032 section 7). npm only when absent.
   */
  syncedEcosystems?: readonly string[];
  /** Milliseconds of the sync's deadlines (Date.now when absent; a test can move it). */
  clock?: () => number;
}

export const appJwt = (deps: SyncDeps) =>
  createAppJwt(deps.signer, deps.appId, deps.now());

/** First keys of the advisory locks (`pg_try_advisory_xact_lock(int, int)`): one holder per repository / installation. */
export const REPOSITORY_LOCK_NAMESPACE = 0x67687379; // 'ghsy'
export const INSTALLATION_LOCK_NAMESPACE = 0x67686973; // 'ghis'

/** A GitHub id (BigInt) as it goes into a job's data or a log line. */
export const idString = (id: bigint | number | string): string => String(id);
