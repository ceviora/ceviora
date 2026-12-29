/**
 * Redis 接続設定の唯一の解決元。
 *
 * - 接続先の解決は `resolveRedisConnection()` だけが行う（REDIS_URL > REDIS_HOST / REDIS_PORT / REDIS_PASSWORD）。
 *   `REDIS_PORT` が無いときの既定ポートは 6379 + `BASE_PORT_OFFSET`（既定 30000）で、オフセットはここで 1 回だけ足す。
 * - クライアントは `createRedisClient()` で作る。`lazyConnect: true`（import した時点では接続しない）と
 *   `'error'` ハンドラ（未処理エラーを出さない）が必ず付く。
 * - BullMQ の `connection` には `getBullMQConnection()` を渡す。
 */

import { Redis, type RedisOptions } from 'ioredis';
import { authLogger } from '@/app/lib/monitoring/logger';

/** Redis 標準ポート。公開ポートは 6379 + BASE_PORT_OFFSET（開発のポートの方針）。 */
export const REDIS_CONTAINER_PORT = 6379;
/** `BASE_PORT_OFFSET` が未設定のときの既定値。 */
export const DEFAULT_BASE_PORT_OFFSET = 30000;
const DEFAULT_HOST = 'localhost';

/** 解決済みの接続先。 */
export interface RedisConnectionInfo {
  host: string;
  port: number;
  username?: string;
  password?: string;
  db: number;
  /** `rediss:` のときだけ設定される。 */
  tls?: Record<string, never>;
}

type Env = Readonly<Record<string, string | undefined>>;

function parseBasePortOffset(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_BASE_PORT_OFFSET;
  const offset = Number(raw);
  if (!Number.isInteger(offset) || offset < 0) {
    throw new RangeError('BASE_PORT_OFFSET must be a non-negative integer');
  }
  return offset;
}

function assertPort(port: number, source: string): number {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RangeError(`Redis port out of range (${source}): ${port}`);
  }
  return port;
}

function parseDb(raw: string | undefined, source: string): number {
  if (raw === undefined || raw === '') return 0;
  const db = Number(raw);
  if (!Number.isInteger(db) || db < 0) {
    throw new RangeError(`Redis db must be a non-negative integer (${source})`);
  }
  return db;
}

/**
 * `REDIS_URL` と、明示的に設定された `REDIS_HOST` / `REDIS_PORT` / `REDIS_PASSWORD` が食い違っている変数名を返す。
 * `REDIS_URL` が優先されるので、食い違っていると「設定したつもりの接続先」と実際の接続先が別になる。
 * 値（パスワードを含む）は返さない。
 */
export function findRedisConfigConflicts(env: Env = process.env): string[] {
  const rawUrl = env['REDIS_URL']?.trim();
  if (!rawUrl) return [];

  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return [];
  }

  const conflicts: string[] = [];
  const host = env['REDIS_HOST']?.trim();
  if (host && host !== url.hostname.replace(/^\[|\]$/g, ''))
    conflicts.push('REDIS_HOST');
  const port = env['REDIS_PORT']?.trim();
  if (
    port &&
    Number(port) !== (url.port ? Number(url.port) : REDIS_CONTAINER_PORT)
  )
    conflicts.push('REDIS_PORT');
  const password = env['REDIS_PASSWORD'];
  if (password && url.password && password !== decodeURIComponent(url.password))
    conflicts.push('REDIS_PASSWORD');
  return conflicts;
}

const warnedConflicts = new Set<string>();

function warnOnConflicts(env: Env): void {
  const conflicts = findRedisConfigConflicts(env);
  if (conflicts.length === 0) return;
  const key = conflicts.join(',');
  if (warnedConflicts.has(key)) return;
  warnedConflicts.add(key);
  authLogger.warn(
    `[Redis Config] REDIS_URL takes precedence; these variables disagree with it and are ignored: ${key}`
  );
}

/**
 * 接続先を解決する。
 * 1. `REDIS_URL`（redis: / rediss:）があれば解析する（host / port / username / password / db / tls）。
 *    URL にパスワードが無いときは `REDIS_PASSWORD` を使う。URL と食い違う REDIS_HOST / PORT / PASSWORD があれば warn（1 回）。
 * 2. 無ければ `REDIS_HOST`（既定 localhost）/ `REDIS_PORT` / `REDIS_PASSWORD` / `REDIS_DB`。
 *    `REDIS_PORT` が無いときは 6379 + `BASE_PORT_OFFSET`（既定 30000）。`REDIS_PORT` はそのまま使う（オフセットを足さない）。
 *
 * 秘匿情報（パスワード・URL）は例外メッセージに含めない。
 */
export function resolveRedisConnection(
  env: Env = process.env
): RedisConnectionInfo {
  const rawUrl = env['REDIS_URL']?.trim();

  if (rawUrl) {
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      throw new TypeError('REDIS_URL is not a valid URL');
    }
    if (url.protocol !== 'redis:' && url.protocol !== 'rediss:') {
      throw new TypeError('REDIS_URL must use the redis: or rediss: scheme');
    }

    const dbSegment = url.pathname.replace(/^\//, '');
    const info: RedisConnectionInfo = {
      host: url.hostname
        ? decodeURIComponent(url.hostname).replace(/^\[|\]$/g, '')
        : DEFAULT_HOST,
      port: url.port
        ? assertPort(Number(url.port), 'REDIS_URL')
        : REDIS_CONTAINER_PORT,
      db: parseDb(dbSegment, 'REDIS_URL'),
    };
    if (url.username) info.username = decodeURIComponent(url.username);
    if (url.password) info.password = decodeURIComponent(url.password);
    else if (env['REDIS_PASSWORD']) info.password = env['REDIS_PASSWORD'];
    warnOnConflicts(env);
    if (url.protocol === 'rediss:') info.tls = {};
    return info;
  }

  const explicitPort = env['REDIS_PORT']?.trim();
  const port = explicitPort
    ? assertPort(Number(explicitPort), 'REDIS_PORT')
    : assertPort(
        REDIS_CONTAINER_PORT + parseBasePortOffset(env['BASE_PORT_OFFSET']),
        'REDIS_PORT + BASE_PORT_OFFSET'
      );

  const info: RedisConnectionInfo = {
    host: env['REDIS_HOST']?.trim() || DEFAULT_HOST,
    port,
    db: parseDb(env['REDIS_DB']?.trim(), 'REDIS_DB'),
  };
  if (env['REDIS_PASSWORD']) info.password = env['REDIS_PASSWORD'];
  return info;
}

/**
 * Centralized Redis Configuration
 * Single source of truth for all Redis connections across the application
 */
export interface RedisConfig {
  host: string;
  port: number;
  username?: string;
  password?: string;
  db?: number;
  tls?: Record<string, never>;
  maxRetriesPerRequest: number;
  retryStrategy: (times: number) => number | null;
  reconnectOnError: (err: Error) => boolean;
  enableReadyCheck: boolean;
  lazyConnect: boolean;
  connectTimeout: number;
  commandTimeout: number;
}

/** `resolveRedisConnection()` を使った ioredis 用の既定設定。 */
export function getRedisConfig(): RedisConfig {
  const connection = resolveRedisConnection();

  return {
    ...connection,
    maxRetriesPerRequest: 3,
    retryStrategy: (times: number) => Math.min(times * 50, 2000),
    reconnectOnError: (err: Error) => err.message.includes('READONLY'),
    enableReadyCheck: true,
    lazyConnect: true,
    connectTimeout: 10000, // 10 seconds
    commandTimeout: 5000, // 5 seconds
  };
}

/**
 * URL 形式が必要な利用側向け。`resolveRedisConnection()` の解決済みの値から組み立てる
 * （`REDIS_URL` の文字列をそのまま返さない。`REDIS_URL` と `REDIS_PASSWORD` の二重の持ち方を残さない）。
 * パスワードはログに出さない。
 */
export function getRedisUrl(): string {
  const { host, port, username, password, db, tls } = resolveRedisConnection();
  const user = username ? encodeURIComponent(username) : '';
  const auth = password
    ? `${user}:${encodeURIComponent(password)}@`
    : user
      ? `${user}@`
      : '';
  const hostPart = host.includes(':') ? `[${host}]` : host;
  return `${tls ? 'rediss' : 'redis'}://${auth}${hostPart}:${port}${db ? `/${db}` : ''}`;
}

/**
 * BullMQ の `connection` に渡す設定。
 * BullMQ は Worker のブロッキング接続で `maxRetriesPerRequest: null` を要求し、ready check を使わない。
 * 接続は BullMQ が Queue / Worker を生成した時点で行われる（遅延させたいときは生成側を遅延させる）。
 */
export function getBullMQConnection(
  overrides: RedisOptions = {}
): RedisOptions {
  const { host, port, username, password, db, tls } = resolveRedisConnection();
  return {
    host,
    port,
    ...(username ? { username } : {}),
    ...(password ? { password } : {}),
    db,
    ...(tls ? { tls } : {}),
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
    ...overrides,
  };
}

/** 互換用。新しいコードは `getBullMQConnection()` を使う。 */
export const getRedisConnection = getBullMQConnection;

/** 連続した同じエラーをまとめて出すための状態。 */
interface ErrorDedupState {
  lastMessage: string | null;
  suppressed: number;
}

/**
 * `'error'` ハンドラを付ける。同じメッセージが続く間は最初の 1 回だけ出し、
 * 別のエラーが来たとき、または接続が回復したときに「N 回繰り返した」を 1 行で出す。
 */
export function attachRedisErrorHandler(client: Redis, label = 'redis'): void {
  const state: ErrorDedupState = { lastMessage: null, suppressed: 0 };

  const flush = () => {
    if (state.suppressed > 0) {
      authLogger.warn(
        `[Redis] ${label}: previous error repeated ${state.suppressed} more times`,
        {
          message: state.lastMessage,
        }
      );
    }
    state.suppressed = 0;
  };

  client.on('error', (error: Error) => {
    const message = error?.message ?? String(error);
    if (message === state.lastMessage) {
      state.suppressed += 1;
      return;
    }
    flush();
    state.lastMessage = message;
    authLogger.error(`[Redis] ${label}: connection error`, { message });
  });

  client.on('ready', () => {
    flush();
    state.lastMessage = null;
  });
}

export interface CreateRedisClientOptions extends RedisOptions {
  /** ログに付ける識別名（例: `rate-limiter`）。 */
  label?: string;
}

/**
 * Redis クライアントを作る。`lazyConnect: true`（最初のコマンドまで接続しない）で、
 * `'error'` ハンドラ付き。overrides でその利用箇所に固有の設定（keyPrefix など）を上書きする。
 * `lazyConnect: false` を渡した場合も、ハンドラは必ず付く。
 */
export function createRedisClient(
  overrides: CreateRedisClientOptions = {}
): Redis {
  const { label, ...options } = overrides;
  const { host, port, username, password, db, tls } = resolveRedisConnection();
  const client = new Redis({
    host,
    port,
    ...(username ? { username } : {}),
    ...(password ? { password } : {}),
    db,
    ...(tls ? { tls } : {}),
    lazyConnect: true,
    ...options,
  });
  attachRedisErrorHandler(client, label);
  return client;
}

/**
 * Validate Redis configuration
 */
export function validateRedisConfig(): {
  valid: boolean;
  issues: string[];
  recommendations: string[];
} {
  const issues: string[] = [];
  const recommendations: string[] = [];

  const config = getRedisConfig();

  // Check for required password in production
  if (process.env.NODE_ENV === 'production' && !config.password) {
    issues.push('Redis password not configured in production environment');
    recommendations.push(
      'Set REDIS_PASSWORD (or a REDIS_URL with credentials) in production environment'
    );
  }

  // Check for secure password in production
  if (
    config.password &&
    config.password.includes('dev') &&
    process.env.NODE_ENV === 'production'
  ) {
    issues.push(
      'Redis password appears to be development default in production'
    );
    recommendations.push('Use secure production password for REDIS_PASSWORD');
  }

  return {
    valid: issues.length === 0,
    issues,
    recommendations,
  };
}

/** Redis health check utility */
export async function redisHealthCheck(): Promise<{
  healthy: boolean;
  error?: string;
  config: { host: string; port: number; hasPassword: boolean };
}> {
  const config = getRedisConfig();
  const summary = {
    host: config.host,
    port: config.port,
    hasPassword: !!config.password,
  };
  const client = createRedisClient({
    label: 'health-check',
    maxRetriesPerRequest: 1,
    retryStrategy: () => null,
    commandTimeout: config.commandTimeout,
  });

  try {
    const startTime = Date.now();
    await client.ping();
    authLogger.info(
      `[Redis Health] Connection successful, latency: ${Date.now() - startTime}ms`
    );
    return { healthy: true, config: summary };
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : 'Unknown error';
    authLogger.error(`[Redis Health] Connection failed: ${errorMessage}`);
    return { healthy: false, error: errorMessage, config: summary };
  } finally {
    client.disconnect();
  }
}

/** Configuration logging for debugging（パスワードは出さない） */
export function logRedisConfiguration(): void {
  const config = getRedisConfig();
  const validation = validateRedisConfig();

  authLogger.info('[Redis Config] Current configuration:', {
    host: config.host,
    port: config.port,
    hasPassword: !!config.password,
    db: config.db,
    configValid: validation.valid,
  });

  if (!validation.valid) {
    authLogger.warn('[Redis Config] Configuration issues detected:', {
      issues: validation.issues,
      recommendations: validation.recommendations,
    });
  }
}
