// @vitest-environment node
/**
 * TPA-3 (2026-12-12) against a throwaway pgvector/pgvector:pg16 container (tests/helpers/throwaway-pg.ts; skipped
 * without docker): config/postgres/init-db-prod.sql gives ceviora_migrate, the role `prisma db push` runs as, a
 * lock_timeout of 5 s, so that a schema change gives up (55P03) instead of queueing every read and write of a table
 * behind a long transaction. ceviora_app keeps the server default (the app sets its own per connection). The limit also
 * applies to the CONCURRENTLY index steps that docs/docker.md runs by hand as this role, so the runbook turns it off
 * for that session (`SET lock_timeout = 0`): checked here too.
 */
import { join } from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  docker,
  hasDocker,
  psql as psqlTcp,
  removePg,
  startPg,
  waitReady,
} from '../../helpers/throwaway-pg';

const INIT_PROD = join(
  __dirname,
  '..',
  '..',
  '..',
  'config',
  'postgres',
  'init-db-prod.sql'
);

describe.skipIf(!hasDocker)(
  'TPA-3: the migrate role does not wait long for a table lock',
  () => {
    const DB = 'appdb';
    const name = `ceviora-test-lock-timeout-${process.pid}`;
    const pw = { su: 'su_pw', app: 'app_pw_x', mig: 'mig_pw_x' };
    /** psql as `user`; each statement is its own `-c` (so CONCURRENTLY runs outside a transaction). */
    const psql = (
      user: string,
      password: string,
      sql: string | string[],
      { detach = false } = {}
    ) => psqlTcp(name, { user, password, db: DB }, sql, { detach });

    /** Starts a transaction of the app that reads `table` and stays open for `seconds`, and waits until its lock shows. */
    const holdOpen = (table: string, seconds: number) => {
      const holder = psql(
        'ceviora_app',
        pw.app,
        `begin isolation level repeatable read; select count(*) from public.${table}; select pg_sleep(${seconds}); commit;`,
        { detach: true }
      );
      expect(holder.status, holder.stderr).toBe(0);
      let seen = false;
      for (let i = 0; i < 100 && !seen; i++) {
        const n = psql(
          'su',
          pw.su,
          `select count(*) from pg_locks l join pg_class c on c.oid = l.relation where c.relname = '${table}' and l.granted`
        );
        seen = n.status === 0 && n.stdout.trim() !== '0';
        if (!seen) docker(['exec', name, 'sleep', '0.1']);
      }
      expect(seen, 'the holder never took its lock').toBe(true);
    };

    /** Ends every open holder, so that the next step does not wait for a transaction of an earlier one. */
    const endHolders = () => {
      const r = psql(
        'su',
        pw.su,
        "select count(pg_terminate_backend(pid)) from pg_stat_activity where usename = 'ceviora_app' and query like '%pg_sleep%'"
      );
      expect(r.status, r.stderr).toBe(0);
    };

    beforeAll(() => {
      const r = startPg({
        name,
        user: 'su',
        password: pw.su,
        db: DB,
        env: [
          `CEVIORA_APP_DB_PASSWORD=${pw.app}`,
          `CEVIORA_MIGRATE_DB_PASSWORD=${pw.mig}`,
        ],
        mounts: [[INIT_PROD, '/docker-entrypoint-initdb.d/10-init-db.sql']],
      });
      expect(r.status, r.stderr).toBe(0);
      waitReady(name, 'su', DB);
      const t = psql('ceviora_migrate', pw.mig, [
        'create table public.items (id int primary key, v int)',
        'create table public.others (id int primary key)',
      ]);
      expect(t.status, t.stderr).toBe(0);
    }, 180_000);

    afterAll(() => {
      removePg(name);
    });

    it('sets lock_timeout 5 s for ceviora_migrate only', () => {
      expect(
        psql('ceviora_migrate', pw.mig, 'show lock_timeout').stdout.trim()
      ).toBe('5s');
      expect(
        psql('ceviora_app', pw.app, 'show lock_timeout').stdout.trim()
      ).toBe('0');
    });

    it('makes an ALTER TABLE behind a long transaction give up with 55P03 after about 5 s, changing nothing', () => {
      // A transaction of the app holds a lock on the table for 12 s (longer than the limit)
      holdOpen('items', 12);

      const started = Date.now();
      const alter = psql(
        'ceviora_migrate',
        pw.mig,
        'alter table public.items add column severity smallint'
      );
      const waited = Date.now() - started;
      expect(alter.status).not.toBe(0);
      expect(alter.stderr).toMatch(/lock timeout/);
      expect(waited).toBeGreaterThanOrEqual(4_500);
      expect(waited).toBeLessThan(11_000);
      const columns = psql(
        'su',
        pw.su,
        "select count(*) from information_schema.columns where table_name = 'items' and column_name = 'severity'"
      );
      expect(columns.stdout.trim()).toBe('0');
      endHolders();
    }, 60_000);

    it('makes a CONCURRENTLY index build behind a long transaction on another table fail INVALID, and the runbook steps (lock_timeout 0) build it valid', () => {
      // A build CONCURRENTLY waits for every older snapshot to end, on any table; the wait counts against lock_timeout
      holdOpen('others', 30);
      const failed = psql(
        'ceviora_migrate',
        pw.mig,
        'create index concurrently if not exists items_v on public.items (v)'
      );
      expect(failed.status).not.toBe(0);
      expect(failed.stderr).toMatch(/lock timeout/);
      const valid = () =>
        psql(
          'su',
          pw.su,
          "select indisvalid from pg_index where indexrelid = 'public.items_v'::regclass"
        ).stdout.trim();
      expect(valid()).toBe('f');

      // docs/docker.md: in that session lock_timeout is 0; an INVALID index is dropped and built again. A new holder
      // longer than the 5 s limit, so that the rebuild only succeeds because the limit is off.
      endHolders();
      holdOpen('others', 8);
      const started = Date.now();
      const rebuilt = psql('ceviora_migrate', pw.mig, [
        'set lock_timeout = 0',
        'drop index concurrently if exists public.items_v',
        'create index concurrently if not exists items_v on public.items (v)',
      ]);
      expect(rebuilt.status, rebuilt.stderr).toBe(0);
      // It waited for the holder past the 5 s limit
      expect(Date.now() - started).toBeGreaterThanOrEqual(5_500);
      expect(valid()).toBe('t');
    }, 90_000);
  }
);
