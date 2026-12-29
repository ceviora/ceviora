import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'dotenv';
import { Redis } from 'ioredis';

// The files the development server loads (lib/load-env.ts: @next/env's loadEnvConfig in dev mode), never process.env
const DEV_ENV_FILES = [
  '.env.development.local',
  '.env.local',
  '.env.development',
  '.env',
];
// The repository root, found from this file (not process.cwd(): playwright may be started from another directory)
const REPO_ROOT = join(__dirname, '..', '..');
// The only hosts the reset may connect to: the throwaway Redis of the server under test runs on this machine, and a
// host check (not only the port check below) keeps a mistyped URL from reaching a Redis over the network or a
// container's bridge address, where the development Redis also listens on 6379
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

/** The variables of the repository's dev configuration files, never process.env. */
function readDevEnvFiles(root: string): Record<string, string>[] {
  return DEV_ENV_FILES.map(name => {
    try {
      return parse(readFileSync(join(root, name)));
    } catch {
      return {};
    }
  });
}

function offsetPort(raw: string | undefined): number | undefined {
  const offset =
    raw === undefined || raw.trim() === '' ? undefined : Number(raw);
  return offset !== undefined && Number.isInteger(offset) && offset >= 0
    ? 6379 + offset
    : undefined;
}

/**
 * The host ports of the Redis of every compose file: 36379 (docker-compose.dev.yml), 36382 (docker-compose.pilot.yml)
 * and 46379 (docker-compose.yml). Always denied; kept in step with the compose files by
 * tests/unit/e2e/login-rate-limit-compose-ports.test.ts. Separate from developmentRedisPorts(), whose result for an
 * empty configuration is pinned by tests/unit/e2e/login-rate-limit-parse.test.ts.
 */
export const COMPOSE_REDIS_PORTS: ReadonlySet<number> = new Set([
  36379, 36382, 46379,
]);

/**
 * Ports that must never be reset: the always-on development Redis, i.e. 36379, 6379 + BASE_PORT_OFFSET (default
 * 30000, the same arithmetic as lib/config/redis.config.ts; the shell's value and the dev files' value), and the
 * integer REDIS_PORT of the dev configuration files (DEV_ENV_FILES in `root`, the repository root by default). A REDIS_PORT that only the shell
 * exports is NOT denied: the local gate exports its own throwaway Redis port there.
 */
export function developmentRedisPorts({
  root = REPO_ROOT,
  env = process.env,
}: { root?: string; env?: NodeJS.ProcessEnv } = {}): Set<number> {
  const ports = new Set<number>([36379]);
  const files = readDevEnvFiles(root);
  const offsets = [
    env['BASE_PORT_OFFSET'],
    ...files.map(f => f['BASE_PORT_OFFSET']),
  ].filter((raw): raw is string => raw !== undefined && raw.trim() !== '');
  if (offsets.length === 0) ports.add(6379 + 30000);
  for (const raw of offsets) {
    const port = offsetPort(raw);
    if (port !== undefined) ports.add(port);
  }
  for (const f of files) {
    const envPort = f['REDIS_PORT']?.trim();
    if (envPort && /^\d+$/.test(envPort)) ports.add(Number(envPort));
  }
  return ports;
}

interface ParsedRedisUrl {
  host: string;
  port: number;
  username?: string;
  password?: string;
  db: number;
  tls: boolean;
}

/**
 * Parses E2E_REDIS_URL strictly. ioredis reads URLs differently from WHATWG URL (a scheme-less `host:port`, and
 * `?port=` / `?path=` in the query), so only `redis(s)://host[:port][/db]` without a query is accepted, and the client
 * is built from these parsed parts: the value that was checked is the value that is connected to.
 */
function parseRedisUrl(url: string): ParsedRedisUrl {
  const invalid = new Error(
    'E2E_REDIS_URL is not a valid URL (expected redis://host:port or rediss://host:port)'
  );
  if (!/^rediss?:\/\//i.test(url)) throw invalid;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw invalid;
  }
  if (u.search !== '' || u.hash !== '' || u.hostname === '') throw invalid;
  const dbText = u.pathname.replace(/^\//, '');
  if (dbText !== '' && !/^\d+$/.test(dbText)) throw invalid;
  return {
    host: u.hostname.replace(/^\[|\]$/g, ''),
    port: u.port ? Number(u.port) : 6379,
    username: u.username ? decodeURIComponent(u.username) : undefined,
    password: u.password ? decodeURIComponent(u.password) : undefined,
    db: dbText === '' ? 0 : Number(dbText),
    tls: u.protocol.toLowerCase() === 'rediss:',
  };
}

/**
 * Empties the login route's rate-limit counters (app/api/_lib/middleware/rateLimiter.ts: 5 attempts per address in 15
 * minutes), for specs that sign in more often than that.
 *
 * The counters live in the Redis of the SERVER under test, so the address must be given on purpose, and only through
 * E2E_REDIS_URL (never REDIS_URL: playwright.config.ts loads .env, whose REDIS_URL is the always-on development Redis).
 * Start the server with REDIS_URL set (otherwise the counters live in the server's memory and cannot be reset), and set
 * E2E_REDIS_URL to the same value as the server's REDIS_URL. There is no default, and the development Redis (port
 * 6379 + BASE_PORT_OFFSET, 36379, and the REDIS_PORT of the dev env files; a REDIS_PORT exported by the shell is not
 * read) is refused, and so is any host other than 127.0.0.1, ::1 and localhost. The URL must be
 * `redis(s)://host[:port][/db]` with no query; the client is built from its parsed parts (not lib/config/redis.config.ts, which resolves a default)
 * and fails fast.
 * The Redis ports published by the compose files (COMPOSE_REDIS_PORTS: 36379 dev, 36382 pilot, 46379 production-like)
 * are refused too; tests/unit/e2e/login-rate-limit-compose-forms.test.ts keeps that set in step with the compose files.
 */
export async function resetLoginRateLimit(): Promise<void> {
  const url = process.env['E2E_REDIS_URL'];
  if (!url) {
    throw new Error(
      "resetLoginRateLimit needs the Redis of the server under test: set E2E_REDIS_URL (the same value as the server's REDIS_URL). It never falls back to REDIS_URL or a default address."
    );
  }
  const target = parseRedisUrl(url);
  if (!LOOPBACK_HOSTS.has(target.host.toLowerCase())) {
    throw new Error(
      'E2E_REDIS_URL must point at this machine (127.0.0.1, ::1 or localhost): use the throwaway Redis the server under test uses'
    );
  }
  if (
    developmentRedisPorts().has(target.port) ||
    COMPOSE_REDIS_PORTS.has(target.port)
  ) {
    throw new Error(
      `E2E_REDIS_URL points at port ${target.port}, the development Redis (or the pilot or production-like one): use the throwaway Redis the server under test uses`
    );
  }
  const redis = new Redis({
    host: target.host,
    port: target.port,
    username: target.username,
    password: target.password,
    db: target.db,
    ...(target.tls ? { tls: {} } : {}),
    lazyConnect: true,
    maxRetriesPerRequest: 1,
    retryStrategy: () => null,
  });
  redis.on('error', () => undefined);
  try {
    await redis.connect();
    const keys = await redis.keys('rate_limit:/api/auth/login:*');
    if (keys.length > 0) await redis.del(...keys);
  } finally {
    redis.disconnect();
  }
}
