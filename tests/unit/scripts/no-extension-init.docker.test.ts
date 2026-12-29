// @vitest-environment node
/**
 * The schema needs no PostgreSQL extension: prisma/schema.prisma has no
 * `extensions` and no `postgresqlExtensions` preview feature, and neither init-db.sql nor init-db-prod.sql creates one.
 * Against throwaway containers (tests/helpers/throwaway-pg.ts; skipped without docker): after each init script only
 * plpgsql is installed, and a table with a `gen_random_uuid()` default (built in since PostgreSQL 13) can be created
 * by the application role.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  hasDocker,
  psql,
  removePg,
  startPg,
  waitReady,
} from '../../helpers/throwaway-pg';

// of throwaway containers
const pw = { app: 'app_pw_x', su: 'su_pw' };
const root = join(__dirname, '..', '..', '..');

describe('no PostgreSQL extension is required (static)', () => {
  it('schema.prisma lists no extension and no extensions preview feature', () => {
    const schema = readFileSync(join(root, 'prisma', 'schema.prisma'), 'utf8');
    expect(schema).not.toMatch(/^\s*extensions\s*=/m);
    expect(schema).not.toContain('postgresqlExtensions');
  });

  it.each(['init-db.sql', 'init-db-prod.sql'])(
    '%s does not create an extension',
    file => {
      const sql = readFileSync(join(root, 'config', 'postgres', file), 'utf8')
        .split('\n')
        .filter(line => !line.trimStart().startsWith('--'))
        .join('\n');
      expect(sql).not.toMatch(/CREATE\s+EXTENSION/i);
    }
  );
});

describe.skipIf(!hasDocker)(
  'no PostgreSQL extension is required (docker)',
  () => {
    const dev = `ceviora-test-noext-dev-${process.pid}`;
    const prod = `ceviora-test-noext-prod-${process.pid}`;
    afterAll(() => removePg(dev, prod));

    it('init-db.sql leaves only plpgsql and the app role can create a table with a uuid default', () => {
      const started = startPg({
        name: dev,
        user: 'postgres',
        password: pw.su,
        db: 'appdb',
        env: [`CEVIORA_APP_DB_PASSWORD=${pw.app}`],
        mounts: [
          [
            join(root, 'config', 'postgres', 'init-db.sql'),
            '/docker-entrypoint-initdb.d/10-init-db.sql',
          ],
        ],
      });
      expect(started.status, started.stderr).toBe(0);
      waitReady(dev, 'postgres', 'appdb');
      const ext = psql(
        dev,
        { user: 'postgres', password: pw.su, db: 'appdb' },
        "select string_agg(extname, ',' order by extname) from pg_extension"
      );
      expect(ext.stdout.trim()).toBe('plpgsql');
      const ddl = psql(
        dev,
        { user: 'ceviora_app', password: pw.app, db: 'appdb' },
        'create table public.t (id text primary key default gen_random_uuid()::text); insert into public.t default values; select count(*) from public.t'
      );
      expect(ddl.status, ddl.stderr).toBe(0);
      expect(ddl.stdout.trim().split('\n').pop()).toBe('1');
    }, 120_000);

    it('init-db-prod.sql leaves only plpgsql', () => {
      const started = startPg({
        name: prod,
        user: 'postgres',
        password: pw.su,
        db: 'appdb',
        env: [
          `CEVIORA_APP_DB_PASSWORD=${pw.app}`,
          'CEVIORA_MIGRATE_DB_PASSWORD=mig_pw_x',
        ],
        mounts: [
          [
            join(root, 'config', 'postgres', 'init-db-prod.sql'),
            '/docker-entrypoint-initdb.d/10-init-db.sql',
          ],
        ],
      });
      expect(started.status, started.stderr).toBe(0);
      waitReady(prod, 'postgres', 'appdb');
      const ext = psql(
        prod,
        { user: 'postgres', password: pw.su, db: 'appdb' },
        "select string_agg(extname, ',' order by extname) from pg_extension"
      );
      expect(ext.stdout.trim()).toBe('plpgsql');
    }, 120_000);
  }
);
