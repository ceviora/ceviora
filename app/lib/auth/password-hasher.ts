import bcrypt from 'bcryptjs';
import { Counter } from 'prom-client';
import { isDevelopmentLike } from '@/lib/security/tls-policy';
import {
  metricsRegistry,
  registeredMetric,
} from '@/app/lib/monitoring/metrics';

/**
 * The seam between the password code (password.ts, the login route) and where bcrypt runs (ADR-0027 section 3).
 *
 * In the running server bcrypt runs in worker threads (password-thread-pool.ts), so a comparison (cost 12, about 215
 * ms) does not stop the event loop. server.ts creates the pool, checks it, and registers it here once at startup
 * (`registerPasswordHasher`). Nothing here imports `node:worker_threads` or password.ts, so it can be used from any
 * route bundle and from a test.
 *
 * - Registered: every call goes to the registered implementation. A comparison that is not exactly `true` or `false`
 *   is an unavailable hasher, never a pass.
 * - Not registered, outside development and test (`NODE_ENV` other than empty, `development`, `test`): unavailable
 *   (fail-closed). A path that skipped server.ts must not fall back
 *   to bcrypt on the event loop quietly.
 * - Not registered, development and test (`pnpm dev:next`): bcryptjs in the process.
 *
 * The registration lives on `globalThis` under a registered symbol: server.ts and the Next.js route bundles are
 * separate module instances in one process (the same reason as the trusted-header mark in lib/client-ip-header.ts).
 * Only server.ts registers (tests/unit/security/password-hasher-callers.test.ts).
 */

const UNAVAILABLE_CODES = [
  'not-registered',
  'queue-full',
  'timeout',
  'thread-failed',
  'bad-message',
  'bad-result',
  'closed',
] as const;

export type PasswordHasherUnavailableCode = (typeof UNAVAILABLE_CODES)[number];

/**
 * The longest password the hasher takes, in UTF-16 code units (login's body limit is the same). A longer one is a plain
 * Error before it reaches a thread or bcryptjs: a password of megabytes would otherwise exhaust the heap of a thread
 * (and Node aborts the whole process when a thread runs out of heap).
 */
export const MAX_PASSWORD_LENGTH = 1024;

/** The hasher cannot give an answer (the caller answers 503 + Retry-After; it is not a wrong password). */
export class PasswordHasherUnavailableError extends Error {
  readonly code: PasswordHasherUnavailableCode;
  constructor(code: PasswordHasherUnavailableCode) {
    super(`password hasher unavailable: ${code}`);
    this.name = 'PasswordHasherUnavailableError';
    this.code = code;
  }
}

/**
 * True for the error of this module's class and for the same error made by another module instance (the pool made in
 * server.ts has its own copy of this module, so `instanceof` alone does not hold across bundles).
 */
export function isPasswordHasherUnavailable(
  error: unknown
): error is PasswordHasherUnavailableError {
  if (error instanceof PasswordHasherUnavailableError) return true;
  return (
    error instanceof Error &&
    error.name === 'PasswordHasherUnavailableError' &&
    typeof (error as { code?: unknown }).code === 'string'
  );
}

export interface PasswordHasherImpl {
  compare(password: string, hash: string): Promise<boolean>;
  hash(password: string, cost: number): Promise<string>;
}

const NAME = 'ceviora_auth_password_hasher_unavailable_total';
const unavailable = registeredMetric(
  NAME,
  () =>
    new Counter({
      name: NAME,
      help: 'Password checks that could not run because the hasher was unavailable (answered 503), by reason',
      labelNames: ['reason'] as const,
      registers: [metricsRegistry],
    })
);

// Every series exists at 0 from the first scrape, so increase() counts the first failure of a process
for (const code of UNAVAILABLE_CODES) unavailable.inc({ reason: code }, 0);

const HASHER_KEY = Symbol.for('ceviora.passwordHasher');
const marks = globalThis as unknown as Record<symbol, unknown>;

/** server.ts calls this once at startup, after the pool passed its self test. */
export function registerPasswordHasher(impl: PasswordHasherImpl): void {
  marks[HASHER_KEY] = impl;
}

/** Test helper (and shutdown): forget the registered implementation. */
export function clearPasswordHasher(): void {
  delete marks[HASHER_KEY];
}

function registered(): PasswordHasherImpl | null {
  if (!Object.prototype.hasOwnProperty.call(marks, HASHER_KEY)) return null;
  return (marks[HASHER_KEY] as PasswordHasherImpl | undefined) ?? null;
}

function fail(
  code: PasswordHasherUnavailableCode
): PasswordHasherUnavailableError {
  unavailable.inc({ reason: code });
  return new PasswordHasherUnavailableError(code);
}

// An unavailable error from the implementation is counted and made again with this module's class
function normalize(error: unknown): unknown {
  return isPasswordHasherUnavailable(error) ? fail(error.code) : error;
}

// Without a registered hasher only a development or test process may run bcrypt on the event loop (anything else,
// pilot and staging included, fails closed)
function assertInProcessAllowed(): void {
  if (!isDevelopmentLike(process.env['NODE_ENV'])) throw fail('not-registered');
}

// A plain Error, not unavailable: the caller treats it as a password that does not match
function assertLength(password: string): void {
  if (typeof password !== 'string' || password.length > MAX_PASSWORD_LENGTH) {
    throw new Error('password too long');
  }
}

export async function comparePassword(
  password: string,
  hash: string
): Promise<boolean> {
  assertLength(password);
  const impl = registered();
  if (!impl) {
    assertInProcessAllowed();
    return bcrypt.compare(password, hash);
  }
  let result: unknown;
  try {
    result = await impl.compare(password, hash);
  } catch (error) {
    throw normalize(error);
  }
  if (result !== true && result !== false) throw fail('bad-result');
  return result;
}

export async function hashPassword(
  password: string,
  cost: number
): Promise<string> {
  assertLength(password);
  const impl = registered();
  if (!impl) {
    assertInProcessAllowed();
    return bcrypt.hash(password, cost);
  }
  let result: unknown;
  try {
    result = await impl.hash(password, cost);
  } catch (error) {
    throw normalize(error);
  }
  if (typeof result !== 'string') throw fail('bad-result');
  return result;
}
