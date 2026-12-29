// @vitest-environment node
/**
 * SEC-6 against throwaway pgvector/pgvector:pg16 containers (tests/helpers/throwaway-pg.ts; skipped without docker):
 *     config/postgres/init-db-prod.sql (the production-like docker-compose.yml) splits the database roles.
 *     ceviora_migrate owns the database and its tables (the role `prisma db push` runs as); ceviora_app, the runtime role,
 *     can read and write but cannot run DDL or TRUNCATE, also for tables created after the init. The init refuses to run
 *     without two different passwords, and it moves a database from before the split (ceviora_app owned everything).
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  docker,
  hasDocker,
  psql,
  removePg,
  startPg,
  waitReady,
} from '../../helpers/throwaway-pg';

const ROOT = join(__dirname, '..', '..', '..');
const INIT_PROD = join(ROOT, 'config', 'postgres', 'init-db-prod.sql');
const INIT_DEV = join(ROOT, 'config', 'postgres', 'init-db.sql');

// psql inside the container over TCP with a password (the path the application takes)
const psqlAs =
  (name: string, db: string) => (user: string, password: string, sql: string) =>
    psql(name, { user, password, db }, sql);

describe.skipIf(!hasDocker)('SEC-6: init-db-prod.sql splits the roles', () => {
  const DB = 'appdb';
  const name = `ceviora-test-split-${process.pid}`;
  const legacy = `ceviora-test-split-legacy-${process.pid}`;
  const bare = `ceviora-test-split-bare-${process.pid}`;
  const pw = { su: 'su_pw', app: 'app_pw_x', mig: 'mig_pw_x' };
  const q = psqlAs(name, DB);
  const app = (sql: string) => q('ceviora_app', pw.app, sql);
  const mig = (sql: string) => q('ceviora_migrate', pw.mig, sql);
  const su = (sql: string) => q('su', pw.su, sql);

  const start = (n: string, init: string, env: string[], detach = true) =>
    startPg({
      name: n,
      user: 'su',
      password: pw.su,
      db: DB,
      env,
      mounts: [[init, '/docker-entrypoint-initdb.d/10-init-db.sql']],
      detach,
    });

  beforeAll(() => {
    const r = start(name, INIT_PROD, [
      `CEVIORA_APP_DB_PASSWORD=${pw.app}`,
      `CEVIORA_MIGRATE_DB_PASSWORD=${pw.mig}`,
    ]);
    expect(r.status).toBe(0);
    waitReady(name, 'su', DB);
    // what `prisma db push` does, as the owner role: tables, a sequence-backed column, an enum
    const push = mig(`
      create type public.kind as enum ('a', 'b');
      create table public.items (id serial primary key, v text not null, k public.kind);
      create table public.audit_logs (id text primary key, details jsonb)`);
    expect(push.status, push.stderr).toBe(0);
  }, 180_000);

  afterAll(() => {
    removePg(name, legacy, bare);
  });

  it('creates both roles without any privileged attribute, and ceviora_migrate owns the database and public', () => {
    const roles = su(
      "select rolname || ' ' || rolsuper::int || rolcreatedb::int || rolcreaterole::int || rolreplication::int || rolbypassrls::int from pg_roles where rolname like 'ceviora\\_%' order by 1"
    ).stdout.trim();
    expect(roles).toBe('ceviora_app 00000\nceviora_migrate 00000');
    expect(
      su(
        'select pg_get_userbyid(datdba) from pg_database where datname = current_database()'
      ).stdout.trim()
    ).toBe('ceviora_migrate');
    expect(
      su(
        "select pg_get_userbyid(nspowner) from pg_namespace where nspname = 'public'"
      ).stdout.trim()
    ).toBe('ceviora_migrate');
  });

  it('the runtime role reads and writes (also through the sequence and the enum) and takes advisory locks', () => {
    const r = app(`
      insert into public.items (v, k) values ('x', 'a');
      update public.items set v = 'y' where v = 'x';
      select v from public.items;
      select pg_advisory_xact_lock(hashtext('t'));
      delete from public.items;`);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
  });

  it('the runtime role owns nothing and cannot run DDL, TRUNCATE or create a temp table', () => {
    expect(
      su(
        "select count(*) from pg_class c where pg_get_userbyid(c.relowner) = 'ceviora_app'"
      ).stdout.trim()
    ).toBe('0');
    const denied: Array<[string, RegExp]> = [
      ['create table public.x (id int)', /permission denied for schema public/],
      ['truncate public.items', /permission denied for table items/],
      ['drop table public.items', /must be owner of table items/],
      [
        'alter table public.items add column z int',
        /must be owner of table items/,
      ],
      ['create index i on public.items (v)', /must be owner of table items/],
      ['create schema s', /permission denied for database/],
      [
        'create temp table tt (a int)',
        /permission denied to create temporary tables/,
      ],
      ['drop type public.kind', /must be owner of type kind/],
      ['create role r1', /permission denied to create role/],
    ];
    for (const [sql, re] of denied) {
      const r = app(sql);
      expect(r.status, sql).not.toBe(0);
      expect(r.stderr, sql).toMatch(re);
    }
  });

  it('a table created by the owner role after the init is usable by the runtime role at once (default privileges)', () => {
    expect(
      mig('create table public.later (id serial primary key, n int)').status
    ).toBe(0);
    const r = app(
      'insert into public.later (n) values (1); update public.later set n = 2; select n from public.later; delete from public.later'
    );
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('2');
  });

  it('the owner role can migrate again (db push on a changed schema)', () => {
    expect(mig('alter table public.items add column extra text').status).toBe(
      0
    );
    expect(app('select extra from public.items').status).toBe(0);
  });

  it('refuses to start without two different passwords', () => {
    for (const env of [
      [`CEVIORA_APP_DB_PASSWORD=${pw.app}`],
      [`CEVIORA_MIGRATE_DB_PASSWORD=${pw.mig}`],
      [`CEVIORA_APP_DB_PASSWORD=${pw.app}`, 'CEVIORA_MIGRATE_DB_PASSWORD='],
      ['CEVIORA_APP_DB_PASSWORD=same', 'CEVIORA_MIGRATE_DB_PASSWORD=same'],
      ['CEVIORA_APP_DB_PASSWORD=a/b', `CEVIORA_MIGRATE_DB_PASSWORD=${pw.mig}`],
    ]) {
      const r = start(bare, INIT_PROD, env, false);
      removePg(bare);
      expect(r.status, env.join(',')).not.toBe(0);
      expect(r.stdout + r.stderr).toContain('must both be set');
    }
  }, 240_000);

  it('the runtime role cannot open the maintenance databases', () => {
    const r = q('ceviora_app', pw.app, 'select 1').status;
    expect(r).toBe(0);
    const other = psql(
      name,
      { user: 'ceviora_app', password: pw.app, db: 'postgres' },
      'select 1'
    );
    expect(other.status).not.toBe(0);
    expect(other.stderr).toMatch(/permission denied for database "postgres"/);
  });

  describe('a database from before the split (ceviora_app owned everything)', () => {
    const lq = psqlAs(legacy, DB);
    const lapp = (sql: string) => lq('ceviora_app', pw.app, sql);
    const lsu = (sql: string) => lq('su', pw.su, sql);
    // the init script as the administration role, the way docs/docker.md runs it
    const apply = () =>
      docker(
        [
          'exec',
          '-i',
          '-e',
          `CEVIORA_APP_DB_PASSWORD=${pw.app}`,
          '-e',
          `CEVIORA_MIGRATE_DB_PASSWORD=${pw.mig}`,
          '-e',
          'PGOPTIONS=-c search_path=pg_catalog,pg_temp',
          legacy,
          'psql',
          '-X',
          '-v',
          'ON_ERROR_STOP=1',
          '-U',
          'su',
          '-d',
          DB,
        ],
        readFileSync(INIT_PROD, 'utf8')
      );

    beforeAll(() => {
      const r = start(legacy, INIT_DEV, [`CEVIORA_APP_DB_PASSWORD=${pw.app}`]);
      expect(r.status).toBe(0);
      waitReady(legacy, 'su', DB);
      const setup = lapp(`
        create table public.old_t (id serial primary key, v text);
        insert into public.old_t (v) values ('keep');
        create function public.evil() returns void language plpgsql security definer as $f$ begin execute 'truncate public.old_t'; end $f$;
        grant all on public.old_t to public`);
      expect(setup.status, setup.stderr).toBe(0);
      expect(
        lsu(
          'select pg_get_userbyid(datdba) from pg_database where datname = current_database()'
        ).stdout.trim()
      ).toBe('ceviora_app');
    }, 180_000);

    it('stops, and changes nothing, while ceviora_app has left a SECURITY DEFINER function, an owned function or a PUBLIC grant', () => {
      const a = apply();
      expect(a.status).not.toBe(0);
      expect(a.stderr).toContain('ceviora_app left things');
      expect(a.stderr).toContain('SECURITY DEFINER function: public.evil()');
      expect(a.stderr).toContain('function owned by ceviora_app');
      expect(a.stderr).toContain('granted to PUBLIC on public.old_t');
      // one transaction: no role, no owner change
      expect(
        lsu(
          "select count(*) from pg_roles where rolname = 'ceviora_migrate'"
        ).stdout.trim()
      ).toBe('0');
      expect(
        lsu(
          'select pg_get_userbyid(datdba) from pg_database where datname = current_database()'
        ).stdout.trim()
      ).toBe('ceviora_app');
    });

    it('moves the database once those are removed, is idempotent, and the runtime role then has DML only', () => {
      expect(
        lapp(
          'drop function public.evil(); revoke all on public.old_t from public'
        ).status
      ).toBe(0);
      for (let i = 0; i < 2; i++) {
        const a = apply();
        expect(a.status, a.stderr).toBe(0);
      }
      expect(
        lsu(
          "select pg_get_userbyid(relowner) from pg_class where relname = 'old_t'"
        ).stdout.trim()
      ).toBe('ceviora_migrate');
      const dml = lapp(
        "update public.old_t set v = 'kept'; insert into public.old_t (v) values ('n'); select count(*) from public.old_t"
      );
      expect(dml.status, dml.stderr).toBe(0);
      expect(dml.stdout).toContain('2');
      for (const sql of [
        'truncate public.old_t',
        'alter table public.old_t add column z int',
        'create function public.f() returns int language sql as $$ select 1 $$',
      ]) {
        const r = lapp(sql);
        expect(r.status, sql).not.toBe(0);
        expect(r.stderr, sql).toMatch(/permission denied|must be owner/);
      }
      expect(
        lq(
          'ceviora_migrate',
          pw.mig,
          'alter table public.old_t add column z int'
        ).status
      ).toBe(0);
    });

    it('fails when a table is still owned by another role (a superuser-owned table), until it is moved', () => {
      expect(lsu('create table public.su_t (id int)').status).toBe(0);
      const a = apply();
      expect(a.status).not.toBe(0);
      expect(a.stderr).toContain('not owned by ceviora_migrate');
      expect(a.stderr).toContain('su_t owned by su');
      expect(
        lsu('alter table public.su_t owner to ceviora_migrate').status
      ).toBe(0);
      const b = apply();
      expect(b.status, b.stderr).toBe(0);
      expect(lapp('select count(*) from public.su_t').status).toBe(0);
    });
  });
});
