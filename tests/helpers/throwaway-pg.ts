/**
 * Throwaway PostgreSQL containers for the docker-backed tests (tests/unit/scripts/*.docker.test.ts): pgvector/pgvector:pg16
 * on 127.0.0.1 with a random published port, started with --rm and removed by name at the end of the test.
 * The tests skip when docker or the image is missing (`hasDocker`).
 */
import { spawnSync, type SpawnSyncReturns } from 'child_process';

export const IMAGE = 'pgvector/pgvector:pg16';

export const docker = (
  args: string[],
  input?: string
): SpawnSyncReturns<string> =>
  spawnSync('docker', args, { encoding: 'utf8', input, timeout: 180_000 });

export const hasDocker =
  docker(['info']).status === 0 &&
  docker(['image', 'inspect', IMAGE]).status === 0;

export const sleep = (seconds: number) => spawnSync('sleep', [String(seconds)]);

export interface StartPgOptions {
  name: string;
  user: string;
  password: string;
  db: string;
  /** extra `-e NAME=value` pairs */
  env?: string[];
  /** `-v host:container:ro` mounts */
  mounts?: Array<[host: string, container: string]>;
  /** server settings, e.g. ['log_statement=all'] (passed as `-c`) */
  settings?: string[];
  /** false = run in the foreground (used to see an init script fail) */
  detach?: boolean;
}

/** `docker run` of the image; with detach (default) it returns once the container has been created. */
export function startPg(o: StartPgOptions): SpawnSyncReturns<string> {
  const detach = o.detach ?? true;
  return docker([
    'run',
    ...(detach ? ['-d'] : []),
    '--rm',
    '--name',
    o.name,
    '-e',
    `POSTGRES_USER=${o.user}`,
    '-e',
    `POSTGRES_PASSWORD=${o.password}`,
    '-e',
    `POSTGRES_DB=${o.db}`,
    ...(o.env ?? []).flatMap(e => ['-e', e]),
    ...(o.mounts ?? []).flatMap(([host, inside]) => [
      '-v',
      `${host}:${inside}:ro`,
    ]),
    '-p',
    '127.0.0.1::5432',
    IMAGE,
    ...(o.settings ?? []).flatMap(s => ['-c', s]),
  ]);
}

/** Wait until the real server (not the init phase, which listens on the socket only) answers over TCP. */
export function waitReady(name: string, user: string, db: string) {
  for (let i = 0; i < 90; i++) {
    if (
      docker([
        'exec',
        name,
        'pg_isready',
        '-h',
        '127.0.0.1',
        '-U',
        user,
        '-d',
        db,
      ]).status === 0
    )
      return;
    sleep(1);
  }
  throw new Error(`${name} did not become ready`);
}

export interface PsqlOptions {
  /** `docker exec -d`: start the session and return (a transaction that holds a lock) */
  detach?: boolean;
}

/**
 * psql inside the container over TCP with a password (the path the application takes): no psqlrc (`-X`), tuples only
 * (`-tA`), stop at the first error. Each statement is its own `-c`, so CONCURRENTLY runs outside a transaction.
 */
export function psql(
  name: string,
  login: { user: string; password: string; db: string },
  sql: string | string[],
  { detach = false }: PsqlOptions = {}
): SpawnSyncReturns<string> {
  return docker([
    'exec',
    ...(detach ? ['-d'] : []),
    '-e',
    `PGPASSWORD=${login.password}`,
    name,
    'psql',
    '-X',
    '-h',
    '127.0.0.1',
    '-U',
    login.user,
    '-d',
    login.db,
    '-tA',
    '-v',
    'ON_ERROR_STOP=1',
    ...(Array.isArray(sql) ? sql : [sql]).flatMap(q => ['-c', q]),
  ]);
}

/** The host port that maps to 5432 of the container. */
export function publishedPort(name: string): string {
  const port = (docker(['port', name, '5432/tcp']).stdout.split('\n')[0] ?? '')
    .split(':')
    .pop()!
    .trim();
  if (!/^\d+$/.test(port)) throw new Error(`no published port for ${name}`);
  return port;
}

/**
 * The server log as entries: with `log_line_prefix=%u ` each starts with "<user> LOG:" (or ERROR, STATEMENT, ...), and
 * the lines that do not start an entry are appended to the previous one. Lets a test read who ran what.
 */
export function logEntries(name: string): string[] {
  const log = docker(['logs', name]);
  const out: string[] = [];
  for (const line of (log.stdout + log.stderr).split('\n')) {
    if (
      /^\w* ?(LOG|ERROR|STATEMENT|DETAIL|HINT|WARNING|NOTICE|FATAL|PANIC|CONTEXT):/.test(
        line
      )
    ) {
      out.push(line);
    } else if (out.length > 0) {
      out[out.length - 1] += '\n' + line;
    }
  }
  return out;
}

export const removePg = (...names: string[]) => {
  for (const n of names) docker(['rm', '-f', '-v', n]);
};
