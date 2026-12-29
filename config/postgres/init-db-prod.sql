-- Ceviora: first-start initialisation of the production-like PostgreSQL (docker-compose.yml), mounted at
-- /docker-entrypoint-initdb.d/10-init-db.sql. (dev and pilot use init-db.sql: one application role that owns the
-- database, because `prisma db push` runs with the dev server's role there.)
--
-- Two roles, so that the application cannot change the schema (SEC-6):
--
--   ceviora_migrate  LOGIN, NOSUPERUSER ...; owner of the database and of schema `public`, so it owns every table
--                    `prisma db push` creates. Used by the one-off `migrate` service of docker-compose.yml and by the
--                    hand-run CONCURRENTLY index steps of docs/docker.md (which set lock_timeout 0 for their session).
--                    lock_timeout 5 s, so that a schema change does not queue the application behind it.
--   ceviora_app      LOGIN, NOSUPERUSER ...; NOT an owner. SELECT / INSERT / UPDATE / DELETE on the tables and USAGE /
--                    SELECT on the sequences of `public`, now and (ALTER DEFAULT PRIVILEGES FOR ROLE ceviora_migrate)
--                    for every table or sequence ceviora_migrate creates later. No CREATE, no TRUNCATE, no REFERENCES,
--                    no TRIGGER: it cannot run DDL.
--
-- The bootstrap superuser (POSTGRES_USER) stays the administration role. No PostgreSQL extension is needed (the schema
-- has no vector column); a database that still has the `vector` extension from an earlier version keeps it, untouched.
--
-- Passwords: CEVIORA_APP_DB_PASSWORD and CEVIORA_MIGRATE_DB_PASSWORD (compose passes both to the container). Both are
-- required and must differ; otherwise this script raises an error and the container does not start (fail closed). It is
-- idempotent: it can be run again against an existing database, as the administration role (stop the app first; the
-- ownership change takes locks), with a fixed search_path (docs/docker.md):
--
--   docker exec -i -e PGOPTIONS='-c search_path=pg_catalog,pg_temp' ceviora-postgres-prod \
--     sh -c 'psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < config/postgres/init-db-prod.sql
--
-- A database set up before this split (ceviora_app owns the database and the tables) is moved by the same command: the
-- objects owned by ceviora_app are reassigned to ceviora_migrate, then ceviora_app gets the DML grants above. Take a
-- pg_dump first (docs/docker.md). Everything after the password check is ONE transaction. It fails (and changes nothing)
-- when ceviora_app has left anything that would run with ceviora_migrate's rights after the reassignment (a function it
-- owns, a SECURITY DEFINER function, a trigger / rule / policy on its tables, a view, a grant to PUBLIC), and when an
-- object in `public` is still owned by another role at the end (a superuser-owned table from before ceviora_app: move it
-- with `ALTER TABLE ... OWNER TO ceviora_migrate`, docs/docker.md).
--
-- Runs as a superuser: search_path is fixed to pg_catalog and every name is qualified, so nothing in `public` (which
-- an owner of it could seed with operators or functions) is resolved or run.
\set ON_ERROR_STOP on
SET search_path = pg_catalog, pg_temp;

-- an unset variable must read as empty (not as an undefined psql variable), so the check below reports it
\set app_pw ''
\set migrate_pw ''
\getenv app_pw CEVIORA_APP_DB_PASSWORD
\getenv migrate_pw CEVIORA_MIGRATE_DB_PASSWORD
\set role_attrs 'LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS'

-- both set, URL-safe (they sit inside DATABASE_URLs), and different
SELECT (:'app_pw' ~ '^[0-9A-Za-z_-]+$' AND :'migrate_pw' ~ '^[0-9A-Za-z_-]+$' AND :'app_pw' <> :'migrate_pw') AS pw_ok \gset
\if :pw_ok
\else
  DO $fail$ BEGIN RAISE EXCEPTION 'init-db-prod.sql: CEVIORA_APP_DB_PASSWORD and CEVIORA_MIGRATE_DB_PASSWORD must both be set (letters, digits, _ and -; use hex) and different'; END $fail$;
\endif

BEGIN;

-- A database from before the split: ceviora_app owned it and could leave things behind that would start to run with
-- ceviora_migrate's rights once ownership moves. Stop (nothing is changed) and let the operator look.
DO $check$
DECLARE
  app oid := (SELECT oid FROM pg_roles WHERE rolname = 'ceviora_app');
  found text;
BEGIN
  IF app IS NULL THEN RETURN; END IF;
  SELECT string_agg(what, E'\n  ') INTO found FROM (
    SELECT 'function owned by ceviora_app: ' || p.oid::regprocedure AS what FROM pg_proc p WHERE p.proowner = app
    UNION ALL
    SELECT 'SECURITY DEFINER function: ' || p.oid::regprocedure FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE p.prosecdef AND n.nspname NOT LIKE 'pg\_%' AND n.nspname <> 'information_schema'
        AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
    UNION ALL
    SELECT 'operator owned by ceviora_app: ' || o.oid::regoperator FROM pg_operator o WHERE o.oprowner = app
    UNION ALL
    SELECT 'view / foreign table / composite type owned by ceviora_app: ' || c.oid::regclass FROM pg_class c
      WHERE c.relowner = app AND c.relkind IN ('v', 'm', 'f', 'c')
    UNION ALL
    SELECT 'trigger ' || t.tgname || ' on ' || t.tgrelid::regclass FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
      WHERE NOT t.tgisinternal AND c.relowner = app
    UNION ALL
    SELECT 'rule ' || r.rulename || ' on ' || r.ev_class::regclass FROM pg_rewrite r JOIN pg_class c ON c.oid = r.ev_class
      WHERE c.relowner = app AND c.relkind IN ('r', 'p')
    UNION ALL
    SELECT 'policy ' || pol.polname || ' on ' || pol.polrelid::regclass FROM pg_policy pol JOIN pg_class c ON c.oid = pol.polrelid
      WHERE c.relowner = app
    UNION ALL
    SELECT 'privilege ' || a.privilege_type || ' granted to PUBLIC on ' || c.oid::regclass
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace, LATERAL aclexplode(c.relacl) a
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f') AND a.grantee = 0
  ) s;
  IF found IS NOT NULL THEN
    RAISE EXCEPTION E'init-db-prod.sql: ceviora_app left things that would run with ceviora_migrate''s rights; review and remove them, then run this again:\n  %', found;
  END IF;
END
$check$;

SELECT format('CREATE ROLE ceviora_migrate %s PASSWORD %L', :'role_attrs', :'migrate_pw')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ceviora_migrate') \gexec
SELECT format('ALTER ROLE ceviora_migrate %s PASSWORD %L', :'role_attrs', :'migrate_pw') \gexec
-- `prisma db push` gives up after 5 s of waiting for a table lock (55P03) instead of queueing behind a long
-- transaction while every read and write of that table queues behind it (the app's own lock_timeout is 10 s, so the
-- CI check would answer 503). The statement that timed out changed nothing: run `migrate` again (docs/docker.md).
ALTER ROLE ceviora_migrate SET lock_timeout = '5s';

SELECT format('CREATE ROLE ceviora_app %s PASSWORD %L', :'role_attrs', :'app_pw')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ceviora_app') \gexec
SELECT format('ALTER ROLE ceviora_app %s PASSWORD %L', :'role_attrs', :'app_pw') \gexec

-- A database from before the split: what ceviora_app owned (tables, sequences, types, the schema and the database
-- itself) becomes ceviora_migrate's. A no-op when it owns nothing (a new volume).
REASSIGN OWNED BY ceviora_app TO ceviora_migrate;

ALTER DATABASE :"DBNAME" OWNER TO ceviora_migrate;
ALTER SCHEMA public OWNER TO ceviora_migrate;

-- Nobody but the two roles connects to this database, and nobody but the superuser to the maintenance databases
-- (the default grants CONNECT and TEMPORARY to PUBLIC, so ceviora_app could otherwise open `postgres` and create
-- temp tables there).
REVOKE CONNECT, TEMPORARY ON DATABASE postgres, template1 FROM PUBLIC;
REVOKE ALL ON DATABASE :"DBNAME" FROM PUBLIC;
GRANT CONNECT ON DATABASE :"DBNAME" TO ceviora_migrate, ceviora_app;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT ALL ON SCHEMA public TO ceviora_migrate;
GRANT USAGE ON SCHEMA public TO ceviora_app;

-- Existing objects (a no-op on an empty database) and everything ceviora_migrate creates from now on.
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ceviora_app;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM ceviora_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ceviora_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ceviora_app;
ALTER DEFAULT PRIVILEGES FOR ROLE ceviora_migrate IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ceviora_app;
ALTER DEFAULT PRIVILEGES FOR ROLE ceviora_migrate IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ceviora_app;

-- Every relation and type in `public` (extension members aside) must now belong to ceviora_migrate; otherwise the next
-- `prisma db push` fails with "must be owner of ..." long after this script reported success.
DO $own$
DECLARE
  found text;
BEGIN
  SELECT string_agg(what, E'\n  ') INTO found FROM (
    SELECT c.relkind::text || ' ' || c.oid::regclass || ' owned by ' || pg_get_userbyid(c.relowner) AS what
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f') AND pg_get_userbyid(c.relowner) <> 'ceviora_migrate'
        AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
        AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype IN ('a', 'i') AND c.relkind = 'S')
    UNION ALL
    SELECT 'type ' || t.oid::regtype || ' owned by ' || pg_get_userbyid(t.typowner)
      FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE n.nspname = 'public' AND pg_get_userbyid(t.typowner) <> 'ceviora_migrate'
        AND (t.typtype IN ('e', 'd', 'r') OR (t.typtype = 'c' AND (SELECT relkind FROM pg_class WHERE oid = t.typrelid) = 'c'))
        AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_type'::regclass AND d.objid = t.oid AND d.deptype = 'e')
  ) s;
  IF found IS NOT NULL THEN
    RAISE EXCEPTION E'init-db-prod.sql: objects in public are not owned by ceviora_migrate (ALTER ... OWNER TO ceviora_migrate, then run this again):\n  %', found;
  END IF;
END
$own$;

COMMIT;
