import { PrismaPg } from '@prisma/adapter-pg';
import type { PoolConfig } from 'pg';
import { PrismaClient, type Prisma } from './generated/prisma/client';
import { isLockTimeoutError, isStatementTimeoutError } from './db-errors';
import { dbTimeoutsTotal } from '../app/lib/monitoring/metrics';
import { logger } from '../app/lib/monitoring/logger';
import { intEnv } from './config/int-env';

export type PrismaClientOptionsWithoutAdapter = Omit<
  Prisma.PrismaClientOptions,
  'adapter' | 'accelerateUrl'
>;

/**
 * Prisma 7 の PrismaClient は driver adapter が必須。すべての生成箇所はこの関数を通す。
 *
 * - 接続先は DATABASE_URL（Prisma 7 の CLI と違い、アプリ側の .env 読み込みは Next.js / dotenv が行う）。
 * - pg の既定（connectionTimeoutMillis は無制限）に任せず、Prisma 6 に近い値を明示する:
 *   max 10（1 クライアントあたりの接続数）、connectionTimeoutMillis 10 秒（Prisma 6 の pool_timeout 相当。
 *   pg-pool では接続の確立と空き待ちの両方に効く。空き待ちの切れは 503、接続の確立の切れは 500。lib/db-errors.ts）、idleTimeoutMillis 30 秒。
 * - pool.connectionString が undefined のときは DATABASE_URL を使う（undefined で上書きしない）。
 * - タイムアウト（pg の startup parameter。Prisma 6 では URL に書いても効いていなかった）:
 *   idle_in_transaction_session_timeout 60 秒（放置されたトランザクションがロックを持ち続けるのを防ぐ。Prisma の
 *   interactive transaction は最長 30 秒で先に切れるので、その外側の安全網）、statement_timeout 10 分（暴走止め）。
 *   これは createPrismaClient() の既定（レポート生成・バッチ向け）。API 経路の共有クライアント（app/lib/prisma.ts）は
 *   API_STATEMENT_TIMEOUT_MS（15 秒）/ API_LOCK_TIMEOUT_MS（10 秒）で上書きし、データ保持などの長い処理は
 *   バッチ用クライアント（app/lib/prisma-batch.ts）を使う（実測した値）。
 *   環境変数 DATABASE_STATEMENT_TIMEOUT_MS / DATABASE_IDLE_TX_TIMEOUT_MS（ミリ秒の整数のみ）で変更でき、
 *   0 はアプリから設定しない（role / DB / サーバーの既定に従う）。
 * - jit=off（pg の startup parameter `options: '-c jit=off'`。すべての接続に効く。多数の project を横断する文は
 *   見積もりコストが JIT の閾値を超え、コンパイルが文より何倍も遅くなるため）。`pool.options` で上書きできる。
 * - 57014（statement timeout）は db.statement_timeout、55P03（lock timeout）は db.lock_timeout としてログに出し、
 *   ceviora_db_timeouts_total{kind,model} を増やす（他の SQL エラーと区別するため）。
 */
export const PG_INT_MAX = 2_147_483_647;

/**
 * Milliseconds from an environment variable: digits only (so `30s` or `1e5` fall back to the default instead of
 * becoming 30 ms or 1 ms), at most PostgreSQL's int range. An invalid value is warned about once per name (without the
 * value that was given) and the fallback is used.
 */
export function msEnv(name: string, fallback: number): number {
  return intEnv({ name, min: 0, max: PG_INT_MAX, fallback });
}

const DEFAULT_STATEMENT_TIMEOUT_MS = 600_000;
const DEFAULT_IDLE_TX_TIMEOUT_MS = 60_000;
/** Default lock_timeout of the shared (API) client; other clients leave it to the server unless they set it. */
export const API_LOCK_TIMEOUT_MS = 10_000;
/** Default statement_timeout of the shared (API) client: observed max for API queries was 1.4 s. */
export const API_STATEMENT_TIMEOUT_MS = 15_000;

export { isStatementTimeoutError, isLockTimeoutError };

export function createPrismaClient(
  options: PrismaClientOptionsWithoutAdapter = {},
  pool: PoolConfig = {}
): PrismaClient {
  const adapter = new PrismaPg({
    max: 10,
    connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 30_000,
    statement_timeout: msEnv(
      'DATABASE_STATEMENT_TIMEOUT_MS',
      DEFAULT_STATEMENT_TIMEOUT_MS
    ),
    idle_in_transaction_session_timeout: msEnv(
      'DATABASE_IDLE_TX_TIMEOUT_MS',
      DEFAULT_IDLE_TX_TIMEOUT_MS
    ),
    // pg takes `options` from the connection string before this config: a `?options=` in DATABASE_URL turns jit=off off.
    // JIT off for every connection (web, workers, batch): the planner's cost of a statement over many projects crosses
    // the JIT thresholds, and compiling costs several times more than the statement (measured: 847 ms vs 113 ms)
    options: '-c jit=off',
    ...pool,
    connectionString: pool.connectionString ?? process.env['DATABASE_URL'],
  });
  const client = new PrismaClient({ ...options, adapter });
  // Make statement timeouts visible (they otherwise surface as a generic P2010 / driver error)
  return client.$extends({
    query: {
      async $allOperations({ model, operation, args, query }) {
        try {
          return await query(args);
        } catch (error) {
          const kind = isStatementTimeoutError(error)
            ? 'statement'
            : isLockTimeoutError(error)
              ? 'lock'
              : null;
          if (kind) {
            dbTimeoutsTotal.inc({ kind, model: model ?? 'raw' });
            logger.error(
              JSON.stringify({
                level: 'error',
                event: `db.${kind}_timeout`,
                model: model ?? null,
                operation,
              })
            );
          }
          throw error;
        }
      },
    },
  }) as unknown as PrismaClient;
}

export { PrismaClient };
