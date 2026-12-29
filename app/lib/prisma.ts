import type { PrismaClient } from '@/lib/generated/prisma/client';
import {
  API_LOCK_TIMEOUT_MS,
  API_STATEMENT_TIMEOUT_MS,
  createPrismaClient,
  msEnv,
} from '@/lib/prisma-client';
import { intEnv, readIntEnv } from '@/lib/config/int-env';
import { createPrismaMetricsMiddleware } from './monitoring/prisma-middleware';
import { logger } from '@/app/api/_lib/logger';
import { logWarn } from '@/app/lib/logger';

declare global {
  var prisma: PrismaClient | undefined;
}

// Optimized connection pool configuration
// A malformed value (e.g. "10s") falls back to the default instead of becoming NaN, which pg treats as "no limit"
// The timeouts are in seconds and become milliseconds below, so they stop at the last whole second that fits a 32 bit
// timer (a larger one makes setTimeout fire after 1 ms and every connection time out)
const MAX_TIMER_SECONDS = 2_147_483;
const CONNECTION_LIMIT = {
  name: 'DATABASE_CONNECTION_LIMIT',
  min: 1,
  fallback: 25,
} as const;
const POOL_TIMEOUT = {
  name: 'DATABASE_POOL_TIMEOUT',
  min: 1,
  max: MAX_TIMER_SECONDS,
  fallback: 10,
} as const;
const CONNECTION_TIMEOUT = {
  name: 'DATABASE_CONNECTION_TIMEOUT',
  min: 1,
  max: MAX_TIMER_SECONDS,
  fallback: 5,
} as const;
const API_TIMEOUT_MIN_MS = 100;
const API_TIMEOUT_MAX_MS = 60_000;

/**
 * An API-client timeout from the environment: clamped to [100, 60000] ms, so a typo (5 -> 5 ms, 3600000) cannot make
 * every query fail or remove the guard. 0 (= "not set by the app") is accepted outside production only; in production
 * it is treated as invalid (the default is used) and a warning is logged.
 */
function apiTimeoutEnv(name: string, fallback: number, quiet = false): number {
  const value = msEnv(name, fallback);
  if (value === 0) {
    if (process.env['NODE_ENV'] !== 'production') return 0;
    if (quiet) return fallback;
    logWarn(`${name}=0 would disable the API timeout; using ${fallback} ms`, {
      event: 'db.timeout_config',
      name,
    });
    return fallback;
  }
  const clamped = Math.min(
    API_TIMEOUT_MAX_MS,
    Math.max(API_TIMEOUT_MIN_MS, value)
  );
  if (clamped !== value && !quiet) {
    logWarn(
      `${name} is outside ${API_TIMEOUT_MIN_MS}-${API_TIMEOUT_MAX_MS} ms; using ${clamped} ms`,
      {
        event: 'db.timeout_config',
        name,
      }
    );
  }
  return clamped;
}

/**
 * The statement_timeout the API client really runs with (DATABASE_API_STATEMENT_TIMEOUT_MS, clamped as above), for the
 * callers that narrow it and must not go above it (the CI check). 0 means the app sets none (outside production only,
 * the role / database decides): the caller reads it as "no ceiling". Logs nothing.
 */
export function apiStatementTimeoutMs(): number {
  return apiTimeoutEnv(
    'DATABASE_API_STATEMENT_TIMEOUT_MS',
    API_STATEMENT_TIMEOUT_MS,
    true
  );
}

/** The lock_timeout the API client really runs with (DATABASE_LOCK_TIMEOUT_MS); 0 means none, as above. */
export function apiLockTimeoutMs(): number {
  return apiTimeoutEnv('DATABASE_LOCK_TIMEOUT_MS', API_LOCK_TIMEOUT_MS, true);
}

/** The connection pool size the clients really run with (DATABASE_CONNECTION_LIMIT, default 25). Logs nothing. */
export function databaseConnectionLimit(
  env: NodeJS.ProcessEnv = process.env
): number {
  return readIntEnv(CONNECTION_LIMIT, env).value;
}

// The API client no longer reads DATABASE_STATEMENT_TIMEOUT_MS (it is for the batch client and the other createPrismaClient() users): say so once
if (
  process.env['DATABASE_STATEMENT_TIMEOUT_MS'] &&
  !process.env['DATABASE_API_STATEMENT_TIMEOUT_MS']
) {
  logWarn(
    'DATABASE_STATEMENT_TIMEOUT_MS no longer applies to the API client (app/lib/prisma.ts); set DATABASE_API_STATEMENT_TIMEOUT_MS',
    { event: 'db.timeout_config', name: 'DATABASE_STATEMENT_TIMEOUT_MS' }
  );
}

const connectionLimit = intEnv(CONNECTION_LIMIT);
const poolTimeout = intEnv(POOL_TIMEOUT);
const connectionTimeout = intEnv(CONNECTION_TIMEOUT);

export const prisma: PrismaClient =
  global.prisma ||
  (() => {
    // Prisma 7: the URL query parameters used with the Prisma 6 engine (connection_limit, pool_timeout,
    // connect_timeout, pgbouncer, prepare) are ignored by the pg driver adapter, so the same limits are
    // passed as pg Pool settings.
    const client = createPrismaClient(
      {
        log:
          process.env['NODE_ENV'] === 'development'
            ? ['query', 'error', 'warn']
            : process.env['PRISMA_LOG_LEVEL'] === 'debug'
              ? ['query', 'info', 'warn', 'error']
              : ['error'],
        errorFormat:
          process.env['NODE_ENV'] === 'production' ? 'minimal' : 'pretty',
      },
      {
        max: connectionLimit,
        // pg-pool applies this to both establishing a connection and waiting for a free one
        connectionTimeoutMillis:
          Math.max(poolTimeout, connectionTimeout) * 1000,
        // API path limits (measured): statement_timeout 15 s and lock_timeout 10 s.
        // Long work (data retention, cleanup jobs) uses app/lib/prisma-batch.ts. Background processors that still
        // import this client (the crawler and notification workers) run point queries and are subject to the same
        // limits.
        // Services that call createPrismaClient() themselves (report run / execution / scheduler) keep the 10 min default.
        // 0 leaves the setting to the role / database / server (ignored in production).
        statement_timeout: apiTimeoutEnv(
          'DATABASE_API_STATEMENT_TIMEOUT_MS',
          API_STATEMENT_TIMEOUT_MS
        ),
        lock_timeout: apiTimeoutEnv(
          'DATABASE_LOCK_TIMEOUT_MS',
          API_LOCK_TIMEOUT_MS
        ),
      }
    );

    // Note: $use middleware was removed in Prisma 6.x
    // Monitoring is now handled differently

    // Note: $on events were removed in Prisma 6.x
    // Event handling is now done differently

    // On a signal, server.ts and worker.ts close it after the work has ended (app/lib/shutdown.ts)
    process.on('beforeExit', async () => {
      await client.$disconnect();
    });

    return client;
  })();

if (process.env['NODE_ENV'] !== 'production') {
  global.prisma = prisma;
}

// Connection pool health check
export async function checkDatabaseHealth(): Promise<{
  healthy: boolean;
  latency: number;
  connections: number;
}> {
  const start = Date.now();

  try {
    // Simple query to check connection
    await prisma.$queryRaw`SELECT 1`;

    // Get connection pool stats
    const poolStats = await prisma.$queryRaw<
      Array<{
        count: bigint;
      }>
    >`
      SELECT COUNT(*) as count
      FROM pg_stat_activity
      WHERE datname = current_database()
      AND state != 'idle'
    `;

    const activeConnections = Number(poolStats[0]?.count || 0);

    return {
      healthy: true,
      latency: Date.now() - start,
      connections: activeConnections,
    };
  } catch (error) {
    logger.error('[Prisma] Database health check failed:', error);
    return {
      healthy: false,
      latency: Date.now() - start,
      connections: 0,
    };
  }
}

// Export optimized query helpers
export const db = {
  // Batch operations with connection pooling
  async batchCreate<T>(
    model: {
      createMany: (args: {
        data: T[];
        skipDuplicates?: boolean;
      }) => Promise<any>;
    },
    data: T[],
    batchSize = 100
  ): Promise<void> {
    for (let i = 0; i < data.length; i += batchSize) {
      const batch = data.slice(i, i + batchSize);
      await model.createMany({ data: batch, skipDuplicates: true });
    }
  },

  // Streaming query results for large datasets
  async *stream<T>(
    query: () => Promise<T[]>,
    pageSize = 1000
  ): AsyncGenerator<T> {
    let offset = 0;
    let hasMore = true;

    while (hasMore) {
      const results = await query();

      for (const item of results) {
        yield item;
      }

      hasMore = results.length === pageSize;
      offset += pageSize;
    }
  },

  // Connection pool metrics
  async getPoolMetrics(): Promise<{
    max_conn?: number;
    used?: number;
    res_for_super?: number;
    res_for_normal?: number;
  }> {
    const metrics = await prisma.$queryRaw`
      SELECT 
        max_conn,
        used,
        res_for_super,
        res_for_normal
      FROM 
        (SELECT count(*) used FROM pg_stat_activity) t1,
        (SELECT setting::int res_for_super FROM pg_settings WHERE name='superuser_reserved_connections') t2,
        (SELECT setting::int max_conn FROM pg_settings WHERE name='max_connections') t3,
        (SELECT setting::int res_for_normal FROM pg_settings WHERE name='reserved_connections') t4
    `;

    return metrics[0] || {};
  },
};

// Default export for compatibility with lib/prisma.ts imports
export default prisma;
