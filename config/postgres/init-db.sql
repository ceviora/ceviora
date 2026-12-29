-- Ceviora: first-start initialisation of PostgreSQL for dev, pilot and the local gate: ONE application
-- role that owns the database (mounted at /docker-entrypoint-initdb.d/10-init-db.sql). The production-like
-- docker-compose.yml uses init-db-prod.sql instead (two roles: an owner that migrates and a runtime role with DML only).
--
-- The official image runs this once, against POSTGRES_DB as the bootstrap superuser (POSTGRES_USER), and only when
-- the data volume is empty. It is also the single source of the role definition for scripts/dev-db-migrate-role.sh
-- (which feeds it to an existing database after `\set app_pw '<password>'`).
--
--   1. No PostgreSQL extension is created: the schema has no vector column, so a plain PostgreSQL 16 is enough. A database
--      that still has the `vector` extension from an earlier version keeps it, untouched.
--   2. The application role `ceviora_app`: LOGIN, NOSUPERUSER / NOCREATEDB / NOCREATEROLE / NOREPLICATION /
--      NOBYPASSRLS, owner of this database. The bootstrap superuser stays as the administration role.
--
-- The password comes from CEVIORA_APP_DB_PASSWORD (compose passes it to the container) and is never written here.
-- Without a password the role is not created and a message says so; the database is still created.
-- Runs as a superuser: every name below is schema-qualified or in pg_catalog, and scripts/dev-db-migrate-role.sh fixes
-- search_path to pg_catalog,pg_temp for the session (the app role owns `public` and could plant operators there).
\set ON_ERROR_STOP on

\if :{?app_pw}
\else
  \getenv app_pw CEVIORA_APP_DB_PASSWORD
\endif

\if :{?app_pw}
  SELECT (:'app_pw' <> '') AS has_pw \gset
\else
  \set has_pw false
\endif

\set role_attrs 'LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS'

\if :has_pw
  SELECT format('CREATE ROLE ceviora_app %s PASSWORD %L', :'role_attrs', :'app_pw')
  WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ceviora_app') \gexec

  SELECT format('ALTER ROLE ceviora_app %s PASSWORD %L', :'role_attrs', :'app_pw') \gexec

  ALTER DATABASE :"DBNAME" OWNER TO ceviora_app;
  GRANT CONNECT ON DATABASE :"DBNAME" TO ceviora_app;
\else
  \echo 'init-db.sql: CEVIORA_APP_DB_PASSWORD is empty or unset; the ceviora_app role was NOT created'
\endif
