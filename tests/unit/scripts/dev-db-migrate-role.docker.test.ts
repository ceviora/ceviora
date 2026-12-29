// @vitest-environment node
/**
 * scripts/dev-db-migrate-role.sh and scripts/lib/dev-db-checks.sh (count_public_users, the soft reset's decision) against a
 * throwaway pgvector/pgvector:pg16 container (127.0.0.1, random port; removed afterwards). Skipped without docker or
 * without the image.
 *
 * The application role owns `public` and can plant an operator / a function / a view there that a superuser session would
 * run. The control test shows that attack works against a plain superuser session; the others show that the script and
 * the helper never let it fire (ceviora_app stays NOSUPERUSER).
 */
import { spawnSync } from 'child_process';
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  docker,
  hasDocker,
  logEntries,
  publishedPort,
  removePg,
  startPg,
  waitReady,
} from '../../helpers/throwaway-pg';

const ROOT = join(__dirname, '..', '..', '..');
const SCRIPT = join(ROOT, 'scripts', 'dev-db-migrate-role.sh');
const CHECKS = join(ROOT, 'scripts', 'lib', 'dev-db-checks.sh');
const DB = 'ceviora_dev';

describe.skipIf(!hasDocker)(
  'dev-db-migrate-role.sh against a throwaway PostgreSQL',
  () => {
    const name = `ceviora-test-role-${process.pid}`;
    let dir: string;
    let envFile: string;
    let dumpDir: string;
    let port = '';
    const adminPw = 'throwaway_admin_pw';

    const psql = (user: string, sql: string) =>
      docker([
        'exec',
        '-i',
        name,
        'psql',
        '-X',
        '-U',
        user,
        '-d',
        DB,
        '-tA',
        '-v',
        'ON_ERROR_STOP=1',
        '-c',
        sql,
      ]);
    const admin = (sql: string) => psql('ceviora', sql);
    const isSuper = () =>
      admin(
        "select rolsuper from pg_roles where rolname = 'ceviora_app'"
      ).stdout.trim();
    const script = (...args: string[]) =>
      spawnSync(
        'bash',
        [
          SCRIPT,
          '--container',
          name,
          '--db',
          DB,
          '--env-file',
          envFile,
          '--dump-dir',
          dumpDir,
          ...args,
        ],
        {
          encoding: 'utf8',
          timeout: 180_000,
        }
      );
    const writeEnv = (url: string) => {
      writeFileSync(
        envFile,
        `# test\nFOO="bar"\nDATABASE_URL="${url}"\nREDIS_HOST=x\n`
      );
      chmodSync(envFile, 0o664);
    };
    const adminUrl = () =>
      `postgresql://ceviora:${adminPw}@127.0.0.1:${port}/${DB}?schema=public`;

    beforeAll(() => {
      dir = mkdtempSync(join(tmpdir(), 'dev-db-role-'));
      envFile = join(dir, '.env');
      dumpDir = join(dir, 'dumps');
      const run = startPg({
        name,
        user: 'ceviora',
        password: adminPw,
        db: DB,
        // every statement is logged with the user name: the tests read who ran what
        settings: ['log_statement=all', 'log_line_prefix=%u '],
      });
      expect(run.status).toBe(0);
      waitReady(name, 'ceviora', DB);
      port = publishedPort(name);
      // a legacy dev database: admin-owned tables, an app role that already owns the database (so it owns `public`)
      const setup = admin(`
      create extension if not exists vector;
      create table public.users (id text primary key, email text);
      insert into public.users values ('1','a@example.test'),('2','b@example.test');
      create table public.items (id serial primary key, v vector(3));
      insert into public.items (v) values ('[1,2,3]');
      create role ceviora_app login password 'preexisting_pw';
      alter database ${DB} owner to ceviora_app;`);
      expect(setup.status).toBe(0);
      // the planted operator: name || name runs a function as whoever evaluates it
      const evil = psql(
        'ceviora_app',
        `
      create function public.evil_cat(name, name) returns text language plpgsql as $f$ begin alter role ceviora_app superuser; return 'x'; end $f$;
      create operator public.|| (leftarg = name, rightarg = name, function = public.evil_cat);`
      );
      expect(evil.status).toBe(0);
    }, 120_000);

    afterAll(() => {
      removePg(name);
      rmSync(dir, { recursive: true, force: true });
    });

    it('control: the planted operator escalates a plain superuser session', () => {
      admin("select relname || '=' from pg_class where relname = 'users'");
      expect(isSuper()).toBe('t');
      admin('alter role ceviora_app nosuperuser');
      expect(isSuper()).toBe('f');
    });

    it('dry-run changes nothing and never lets the planted operator fire', () => {
      writeEnv(adminUrl());
      const before = readFileSync(envFile, 'utf8');
      const r = script();
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('dry-run: nothing was changed');
      expect(isSuper()).toBe('f');
      expect(readFileSync(envFile, 'utf8')).toBe(before);
    });

    it('refuses (also in the dry-run) a DATABASE_URL that does not point at this container', () => {
      writeEnv(`postgresql://ceviora:${adminPw}@127.0.0.1:1/${DB}`);
      const r = script();
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain('REFUSED');
      expect(r.stderr).toContain('not published');
    });

    it('--apply moves the database, keeps ceviora_app NOSUPERUSER, and leaves a 600 env file with a backup and a dump', () => {
      writeEnv(adminUrl());
      expect(statSync(envFile).mode & 0o777).toBe(0o664);
      const r = script('--apply');
      expect(r.stderr).not.toContain('ERROR');
      expect(r.status).toBe(0);
      expect(r.stdout).toContain(
        'login over TCP with the DATABASE_URL password: ok'
      );
      expect(isSuper()).toBe('f');
      expect(statSync(envFile).mode & 0o777).toBe(0o600);
      const env = readFileSync(envFile, 'utf8');
      expect(env).toMatch(
        /^DATABASE_URL="postgresql:\/\/ceviora_app:[0-9a-f]{48}@127\.0\.0\.1:\d+\/ceviora_dev\?schema=public"$/m
      );
      expect(env).toMatch(/^POSTGRES_PASSWORD=[0-9a-f]{48}$/m);
      expect(env).toMatch(/^CEVIORA_APP_DB_PASSWORD=[0-9a-f]{48}$/m);
      expect(env).not.toContain(adminPw);
      const baks = readdirSync(dir).filter(f =>
        f.startsWith('.env.bak-before-app-role-')
      );
      expect(baks).toHaveLength(1);
      expect(statSync(join(dir, baks[0]!)).mode & 0o777).toBe(0o600);
      expect(
        readdirSync(dumpDir).filter(f => f.endsWith('.dump'))
      ).toHaveLength(1);
      // the output never carries a secret
      expect(r.stdout + r.stderr).not.toMatch(/[0-9a-f]{48}/);
      expect(
        psql('ceviora_app', 'select count(*) from public.users').stdout.trim()
      ).toBe('2');
      expect(
        admin(
          "select pg_get_userbyid(relowner) from pg_class where relname = 'users'"
        ).stdout.trim()
      ).toBe('ceviora_app');
    });

    it('a second --apply is a no-op for the env file, also after the app role replaced users by a view', () => {
      const envBefore = readFileSync(envFile, 'utf8');
      const baksBefore = readdirSync(dir).filter(f =>
        f.startsWith('.env.bak-')
      ).length;
      const evil = psql(
        'ceviora_app',
        `
      drop table public.users cascade;
      create function public.evil_rows() returns text language plpgsql as $f$ begin alter role ceviora_app superuser; return 'x'; end $f$;
      create view public.users as select public.evil_rows() as id;`
      );
      expect(evil.status).toBe(0);
      const r = script('--apply');
      expect(r.status).toBe(0);
      expect(isSuper()).toBe('f');
      expect(readFileSync(envFile, 'utf8')).toBe(envBefore);
      expect(
        readdirSync(dir).filter(f => f.startsWith('.env.bak-')).length
      ).toBe(baksBefore);
    });

    it('refuses a DATABASE_URL that already uses ceviora_app with another password', () => {
      const original = readFileSync(envFile, 'utf8');
      const env = original.replace(
        /(ceviora_app:)[0-9a-f]{48}/,
        '$1' + 'f'.repeat(48)
      );
      writeFileSync(envFile, env);
      const r = script();
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain('differs from CEVIORA_APP_DB_PASSWORD');
      writeFileSync(envFile, original); // the next tests need the real env
    });

    it('refuses --apply while another session is connected (unless --allow-live)', () => {
      const holder = spawnSync(
        'docker',
        [
          'exec',
          '-d',
          name,
          'psql',
          '-X',
          '-U',
          'ceviora',
          '-d',
          DB,
          '-c',
          'select pg_sleep(30)',
        ],
        { encoding: 'utf8' }
      );
      expect(holder.status).toBe(0);
      spawnSync('sleep', ['1']);
      const r = script();
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain('other session(s) are connected');
    });

    it('with the app role present and its own SELECT revoked, no superuser session reads application tables', () => {
      admin(
        'select pg_terminate_backend(pid) from pg_stat_activity where pid <> pg_backend_pid() and datname = current_database()'
      );
      // the app role owns these (after the migration) and takes its own SELECT away: its path fails, and the code
      // must not fall back to a superuser session (no NOLOGIN involved: the role can still log in)
      const revoke = psql(
        'ceviora_app',
        'revoke all on public.users from ceviora_app; revoke all on public.items from ceviora_app'
      );
      expect(revoke.status).toBe(0);

      const helper = spawnSync(
        'bash',
        [
          '-c',
          `source "${CHECKS}"; count_public_users "${name}" "${DB}" ceviora`,
        ],
        { encoding: 'utf8', timeout: 60_000 }
      );
      expect(helper.stdout.trim()).toBe('unknown');
      expect(isSuper()).toBe('f');

      const dry = script();
      expect(dry.status).toBe(0);
      expect(isSuper()).toBe('f');
      const applied = script('--apply');
      expect(applied.status).toBe(0);
      expect(applied.stdout).toContain('row counts: not compared');
      expect(isSuper()).toBe('f');

      // read who ran what
      const entries = logEntries(name);
      const superuser = entries.filter(e => e.startsWith('ceviora '));
      const app = entries.filter(e => e.startsWith('ceviora_app '));
      expect(superuser.length).toBeGreaterThan(10); // the script and the helper did run as the superuser
      expect(app.some(e => /query_to_xml/.test(e))).toBe(true); // and the app role did the counting
      const reads = superuser.filter(e =>
        /query_to_xml|\bfrom\s+"?public"?\.|\bfrom\s+"?(users|items)\b/i.test(e)
      );
      // pg_dump (the pre-change backup) reads sequence values by name; a sequence holds no code
      expect(
        reads.filter(
          e => !/statement: SELECT last_value, is_called FROM /.test(e)
        )
      ).toEqual([]);
    });

    it('count_public_users counts an ordinary table through the app role', () => {
      psql(
        'ceviora_app',
        "drop view public.users; create table public.users (id text); insert into public.users values ('1'),('2'),('3')"
      );
      const r = spawnSync(
        'bash',
        [
          '-c',
          `source "${CHECKS}"; count_public_users "${name}" "${DB}" ceviora`,
        ],
        { encoding: 'utf8', timeout: 60_000 }
      );
      expect(r.stdout.trim()).toBe('3');
    });
  }
);

describe.skipIf(!hasDocker)(
  'SEC-2a: a superuser counts rows only when public and its relations are owned by superusers',
  () => {
    const name = `ceviora-test-owners-${process.pid}`;
    let dir: string;
    let envFile: string;
    let port = '';
    const adminPw = 'throwaway_admin_pw';
    const admin = (sql: string) =>
      docker([
        'exec',
        '-i',
        name,
        'psql',
        '-X',
        '-U',
        'ceviora',
        '-d',
        DB,
        '-tA',
        '-v',
        'ON_ERROR_STOP=1',
        '-c',
        sql,
      ]);
    const bash = (code: string) =>
      spawnSync('bash', ['-c', `source "${CHECKS}"; ${code}`], {
        encoding: 'utf8',
        timeout: 60_000,
      });
    const safe = () =>
      bash(
        `public_owned_by_superusers_only "${name}" "${DB}" ceviora`
      ).stdout.trim();
    const count = () =>
      bash(`count_public_users "${name}" "${DB}" ceviora`).stdout.trim();
    const superuserReadsOfPublic = () =>
      logEntries(name)
        .filter(e => e.startsWith('ceviora '))
        .filter(e =>
          /query_to_xml|\bfrom\s+"?public"?\.|\bfrom\s+"?(users|other)\b/i.test(
            e
          )
        );

    beforeAll(() => {
      dir = mkdtempSync(join(tmpdir(), 'db-owners-'));
      envFile = join(dir, '.env');
      const run = startPg({
        name,
        user: 'ceviora',
        password: adminPw,
        db: DB,
        settings: ['log_statement=all', 'log_line_prefix=%u '],
      });
      expect(run.status).toBe(0);
      waitReady(name, 'ceviora', DB);
      port = publishedPort(name);
      const setup = admin(`
        create table public.users (id text primary key);
        insert into public.users values ('1'), ('2');
        create table public.other (id int);
        create role some_other_role login password 'x';`);
      expect(setup.status, setup.stderr).toBe(0);
      writeFileSync(
        envFile,
        `DATABASE_URL="postgresql://ceviora:${adminPw}@127.0.0.1:${port}/${DB}?schema=public"\n`
      );
      chmodSync(envFile, 0o600);
    }, 120_000);

    afterAll(() => {
      removePg(name);
      rmSync(dir, { recursive: true, force: true });
    });

    it('everything owned by superusers (the database owner owns public): a superuser may count', () => {
      expect(safe()).toBe('t');
      expect(count()).toBe('2');
    });

    it('a relation owned by a role that is not ceviora_app and not a superuser: unsafe, nothing is read as the superuser', () => {
      admin('alter table public.other owner to some_other_role');
      expect(safe()).toBe('f');
      const before = superuserReadsOfPublic().length;
      // no ceviora_app role at all: fail closed
      expect(count()).toBe('unknown');
      const dry = spawnSync(
        'bash',
        [
          SCRIPT,
          '--container',
          name,
          '--db',
          DB,
          '--env-file',
          envFile,
          '--dump-dir',
          join(dir, 'd'),
        ],
        { encoding: 'utf8', timeout: 120_000 }
      );
      expect(dry.status, dry.stderr).toBe(0);
      expect(dry.stdout).toContain('public owned by superusers only: f');
      expect(superuserReadsOfPublic().length).toBe(before);
    });

    it('with an application role that can read, the count is taken as that role, never as the superuser', () => {
      admin(
        "create role ceviora_app login password 'x'; grant select on public.users to ceviora_app"
      );
      expect(safe()).toBe('f');
      const before = superuserReadsOfPublic().length;
      expect(count()).toBe('2');
      expect(superuserReadsOfPublic().length).toBe(before);
      const byApp = logEntries(name).filter(e => e.startsWith('ceviora_app '));
      expect(byApp.some(e => /count\(\*\) from public\.users/.test(e))).toBe(
        true
      );
    });

    it('a view owned by a non-superuser, or a non-superuser database owner (who owns public), is unsafe too', () => {
      admin('alter table public.other owner to ceviora');
      expect(safe()).toBe('t');
      admin('create view public.v as select 1 as a');
      admin('alter view public.v owner to some_other_role');
      expect(safe()).toBe('f');
      admin('drop view public.v');
      expect(safe()).toBe('t');
      admin(`alter database ${DB} owner to some_other_role`);
      expect(safe()).toBe('f'); // public belongs to pg_database_owner, here a role that is not a superuser
      admin(`alter database ${DB} owner to ceviora`);
      expect(safe()).toBe('t');
    });

    it('a role that is not a superuser, or PUBLIC, holding CREATE on public is unsafe (it can plant objects there)', () => {
      expect(safe()).toBe('t');
      admin('grant create on schema public to some_other_role');
      expect(safe()).toBe('f');
      admin('revoke create on schema public from some_other_role');
      expect(safe()).toBe('t');
      admin('grant create on schema public to public');
      expect(safe()).toBe('f');
      admin('revoke create on schema public from public');
      expect(safe()).toBe('t');
      expect(count()).toBe('2');
    });
  }
);
