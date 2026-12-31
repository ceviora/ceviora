English | [日本語](./docker.ja.md)

# Ceviora Docker Setup Guide

On macOS or with zsh: the blocks below have comments, which an interactive zsh does not take. Run `setopt interactive_comments` once in the terminal first.

## Try it, or set it up, with one command

- **See it with sample data**: `./ceviora demo` starts a separate copy with made-up companies and packages, for this computer only. It uses no `.env` and does not touch another Ceviora on the computer.
- **Set up your own server**: `./ceviora setup` asks a few questions and does the steps of [Production Deployment](#production-deployment) for you, the first user included.

Both need Docker with Docker Compose v2.24 or later, and neither needs Node.js or pnpm. Both ask for English or Japanese first (`--lang en` or `--lang ja` skips the question). `./ceviora --help` lists the options. Open the address with Chrome, Edge or Firefox when it is `http://localhost`: the login cookie is marked Secure, and Safari may not keep it there.

## Development Quick Start

To change Ceviora itself. To use it, take the section above.

1. **Clone the repository and navigate to project directory**

   ```bash
   git clone https://github.com/ceviora/ceviora
   cd ceviora
   ```

2. **Copy environment file**

   ```bash
   cp .env.example .env
   ```

   Then fill in the values that [Develop Ceviora](./development.md) names: Compose stops while `POSTGRES_PASSWORD` or `REDIS_PASSWORD` is missing. It does not stop for `CEVIORA_APP_DB_PASSWORD`: the database is then made without the role of the app, and setting the value later does not add it (see "An existing volume" below).

3. **Start the development environment**

   ```bash
   docker compose -f docker-compose.dev.yml up -d postgres redis
   # or
   ./start-dev.sh
   ```

   The first command starts PostgreSQL and Redis only: go on with [Develop Ceviora](./development.md). `./start-dev.sh` also installs the packages, sets up an empty database and starts the app. It stops whatever uses port 33000 without asking.

## Development Environment

The development Docker setup includes:

- **Next.js 16** application with hot-reload
- **PostgreSQL 16** (no extension is needed)
- **Redis 7** for BullMQ queue management

### Service URLs

| Service     | URL                    | Port  |
| ----------- | ---------------------- | ----- |
| Next.js App | http://localhost:33000 | 33000 |
| PostgreSQL  | localhost:35433        | 35433 |
| Redis       | localhost:36379        | 36379 |

Compose publishes every port on loopback only. `pnpm dev`, which `./start-dev.sh` runs, listens on every interface unless `BIND_HOST=127.0.0.1` is set in `.env`. The app container's address comes from `APP_PUBLISH_ADDRESS` (default `127.0.0.1`, read from the same `.env` as `docker-compose.yml`); set it only to reach the dev app from another host, which then sees its stack traces.

### Default Credentials

- **PostgreSQL**: there are two roles. The app connects as **`ceviora_app`** (`NOSUPERUSER`, the DB owner; `DATABASE_URL` in `.env`), and **`ceviora`** (the bootstrap superuser) is kept for administration. The passwords are `CEVIORA_APP_DB_PASSWORD` / `POSTGRES_PASSWORD` in `.env` (both are required; a hard reset creates them as random values; there is no fixed or default value). **First time (when you create `.env` by hand)**: run `openssl rand -hex 24` twice and write the results to `CEVIORA_APP_DB_PASSWORD` and `POSTGRES_PASSWORD`, make the password in `DATABASE_URL` the same as the former, then run `docker compose -f docker-compose.dev.yml up -d postgres redis` and `pnpm db:push`. If that is too much trouble, use `./start-dev.sh --reset-hard` (it deletes the DB, `.env`, and node_modules, so use it only in an environment that has no data).
- **Redis**: the password is `REDIS_PASSWORD` in `.env` (required. It is not in `config/redis.conf`; `docker-compose.dev.yml` passes it with `--requirepass`. If it is not set, compose stops). `./start-dev.sh` and `./reset-dev.sh` create it as a random value if it is missing. After changing the value, recreate the redis container (`docker compose -f docker-compose.dev.yml up -d redis`; `redis_data` is kept).
- **How the roles are created**: on the first start with an empty volume, `config/postgres/init-db.sql` (mounted at `/docker-entrypoint-initdb.d/10-init-db.sql`) creates `ceviora_app` and makes it the DB owner. No PostgreSQL extension is needed (the schema has no vector column). A database that still has the `vector` extension from an earlier version keeps it: `prisma db push` does not drop it and nothing here removes it. If `CEVIORA_APP_DB_PASSWORD` is empty, the role is not created (this appears in the log).
- **An existing volume** (init does not run) is migrated with `scripts/dev-db-migrate-role.sh`. It is **dev only** (it reads and writes the repository's `.env`. The production-like setup and the pilot pass credentials through compose variables and have no data to migrate). The default is a dry run (it also runs the refusal checks). Before `--apply`, stop the app and the worker. If you run them as systemd user services with these names, that is `systemctl --user stop ceviora-dev ceviora-worker-dev`, and after it run `docker compose -f docker-compose.dev.yml up -d --no-deps postgres` and `systemctl --user start ...`. `--apply` takes a pg_dump, then switches the role, the owner of all objects, and `DATABASE_URL`, and verifies over TCP (scram) as `ceviora_app`. If `.env` has no `POSTGRES_PASSWORD`, it creates one and sets it on the administration role. It is idempotent. The administration session fixes `search_path` to `pg_catalog` (because `public` is owned by `ceviora_app`, and the superuser must not run operators or views there).
- The shadow DB of migrate dev (it needs `CREATEDB`) cannot be created by `ceviora_app`. This repository applies the schema with `pnpm db:push` (`prisma db push`).

## Available Commands

### Docker Management

There are no `pnpm docker:*` scripts; use Docker Compose directly.

```bash
# Start the development services (PostgreSQL and Redis; add `app` to run the app in a container too, after `pnpm install`
# on the host: the container uses the host's lib/ with the generated Prisma client)
docker compose -f docker-compose.dev.yml up -d postgres redis

# Stop all services
docker compose -f docker-compose.dev.yml down

# View logs
docker compose -f docker-compose.dev.yml logs -f

# Execute a command in the app container
docker compose -f docker-compose.dev.yml exec app <command>

# Rebuild the app image
docker compose -f docker-compose.dev.yml build app
```

(`down -v` also deletes the data volumes. Do not add `-v` unless you want an empty database.)

### Database Management

```bash
# Create or update the tables (on the host, with DATABASE_URL in .env)
pnpm db:push

# Seed the database (development only)
pnpm db:seed

# Open Prisma Studio
pnpm db:studio
```

### Testing

```bash
pnpm exec vitest run    # unit tests
pnpm test:e2e           # E2E tests (what they need: e2e/README.md)
```

## Production Deployment

**You need**: Docker with Docker Compose v2.24 or later; about 2 GB of free memory and 5 GB of disk; the local ports 33000, 35432 and 46379; and, for use by others, a reverse proxy with TLS. `./ceviora setup` does steps 1 to 3 and makes the first user. By hand, make the first user with the `tools` service ([below](#the-first-user-production-like-setup)), or with Node.js (see `.nvmrc`) and pnpm 10 (`npm install -g pnpm@10`) on the host.

To run it on this computer only, without a proxy, set `APP_URL=http://localhost:33000` and `TRUSTED_PROXY_HOPS=0` in step 1 and open exactly that address. One error about `APP_URL` in the log is expected then. With an http address, team invitations cannot be sent and mails carry no links: both need an https `APP_URL`.

1. **Make the `.env` of the deployment**

   Compose reads these values. It stops while one is missing, except for `POSTGRES_*` and `JWT_*` (it only warns and uses an empty value) and `TRUSTED_PROXY_HOPS` (it uses `0` without a warning). Do not copy `.env.example` for this: it is for development, and its JWT values are placeholders that a production start refuses. Set `APP_URL` to the origin the app is opened at. The block does not overwrite an existing `.env`. Apart from the news crawler (it fetches only the feeds a `SUPER_ADMIN` registers, and deletes news older than 90 days and suspected vendor breaches older than 365 days) and the delivery of notifications, everything that downloads, sends or deletes stays off until you add its switch (`.env.example` describes them); mail needs `SMTP_HOST`.

   `TRUSTED_PROXY_HOPS` is the number of reverse proxies in front of the app that append to `X-Forwarded-For`. The app is published on 127.0.0.1 only and `APP_URL` is https, so there is normally one. With `0` behind a proxy, every visitor counts as the same address: five logins by anybody in 15 minutes, successful ones included, block the login of everybody. Never set it higher than the real number: a client could then choose its own address with that header. Without a proxy it is `0`.

   ```bash
   ( set -C; umask 077; cat > .env <<EOF
   APP_URL=https://ceviora.example.com
   TRUSTED_PROXY_HOPS=1
   POSTGRES_USER=ceviora
   POSTGRES_DB=ceviora
   POSTGRES_PASSWORD=$(openssl rand -hex 32)
   CEVIORA_APP_DB_PASSWORD=$(openssl rand -hex 32)
   CEVIORA_MIGRATE_DB_PASSWORD=$(openssl rand -hex 32)
   REDIS_PASSWORD=$(openssl rand -hex 32)
   JWT_SECRET=$(openssl rand -hex 32)
   JWT_REFRESH_SECRET=$(openssl rand -hex 32)
   CEVIORA_PROD_POSTGRES_VOLUME=ceviora-prod_postgres_data
   CEVIORA_PROD_REDIS_VOLUME=ceviora-prod_redis_data
   EOF
   )
   ```

   Keep this file: the database passwords are set on the first start of the empty volume, and other values do not open it later.

2. **Build production image**

   ```bash
   docker compose -f docker-compose.yml --profile migrate build --pull --no-cache app migrate
   ```

   Always with `--pull --no-cache`. The Dockerfile runs `apk upgrade`, but Docker reuses the result of an earlier build while the text and the base image are the same, so an image built from the cache can keep packages whose vulnerabilities are already fixed. For the same reason step 3 does not use `--build`.

3. **Run with production docker-compose**

   ```bash
   docker compose -f docker-compose.yml up -d postgres redis
   docker compose -f docker-compose.yml --profile migrate run --rm -T migrate
   docker compose -f docker-compose.yml up -d
   ```

   **`APP_URL` is required** (the origin the app is opened at, `https://app.example.com`; `up` and `config` stop while it is unset). Mail links, the same-origin check of login and the Socket.IO CORS origin use it. **An existing `.env` that does not have it makes compose stop**: add `APP_URL` before the next `up`. In production the server and the worker log one error at start when it is not a usable https origin or `SMTP_HOST` is unset (they still start; no mail is sent without `SMTP_HOST`). `NEXTAUTH_*` is no longer needed (nothing reads it). The unified rate limiter is on for app by default: if the existing `.env` has `UNIFIED_RATE_LIMITING=false` (for example copied from an old `.env.example`), delete it; while it is not `true`, the server logs one error at start in production. Outside development and test, SMTP on a port other than 465 requires STARTTLS: a relay that does not offer it is not sent to.

   Before `up -d`, run `docker compose -f docker-compose.yml config | grep VENDOR_INCIDENT` and check that `VENDOR_INCIDENT_JOB_ENABLED` has the intended value in both app and worker (`false` until the conditions for enabling it are met). Since the version of 2026-11-18, compose passes this value from `.env`, so if you reuse the dev `.env`, the job starts running even though nobody enabled it. Compose passes more switches from `.env` than it used to, so the first `up` after an upgrade also needs `docker compose -f docker-compose.yml config | grep -E '_ENABLED|UNIFIED_RATE_LIMITING|SMTP_HOST|host_ip'`: check that every switch has the value you intend, that the limiter is `true`, that `SMTP_HOST` is the relay you intend, and that the port is published where you intend.

   **`ceviora_migrate` waits at most 5 s for a table lock** (`lock_timeout`, set by `config/postgres/init-db-prod.sql`). A `migrate` that ends with `canceling statement due to lock timeout` (55P03) met a long transaction on the table; the statement that timed out changed nothing, so run `migrate` again (it applies what is left), preferably while the sync, the re-match and the retention job are not running. Without the limit, an `ALTER TABLE` waiting behind a long transaction holds every read and write of the table behind it, and the app (its own `lock_timeout` is 10 s) answers 503 to the CI check. The limit applies to every session that logs in as `ceviora_migrate`, including the `CONCURRENTLY` index steps run by hand (below), which turn it off for their own session. A database set up before 2026-12-12 gets the setting when `init-db-prod.sql` is run again (below; that stops the app), or with `ALTER ROLE ceviora_migrate SET lock_timeout = '5s';` as the administration role (it takes no table lock, so the app keeps running; it applies to the sessions that start afterwards). Check it with `SELECT rolconfig FROM pg_roles WHERE rolname = 'ceviora_migrate';`, which returns `{lock_timeout=5s}`. To remove it: `ALTER ROLE ceviora_migrate RESET lock_timeout;`.

   **`up -d` does not run `migrate`. At every deploy, always run `migrate` first, before replacing the app** (build the images first, as in step 2: the `migrate` image has the `schema.prisma` of the version being deployed. Without the build, an old schema is pushed). `db push` refuses changes that lose data (the flag that allows data deletion is not set): with `-T`, as in step 3, it ends with an error and changes nothing. **Without `-T` it asks instead, and answering `y` deletes at once.** After such a refusal, **first look at the exact statements with `prisma migrate diff`**, and go on only when every deletion in them is one you decided on. (a) They only delete: replace the app with the new one (the last command of step 3), take a backup, run `migrate` once without `-T`, compare the columns of the warning, and answer. (b) They also add columns or tables (the refusal left those out too, so neither the new app nor a mix would work): stop app and worker, take the backup after that, run `migrate` once without `-T` in the same way, and start the new version with `up -d`. However, an empty table and a column that is null in every row are dropped without confirmation, so **for a version that only drops columns or tables, replace the app first and run `migrate` afterwards** (the old app fails by reading the dropped column), and for one that drops some and adds others, follow (b) even when nothing was refused. **To go back from such a version, the order is the other way round**: push the old schema first, then put the old app back (the columns come back, their values do not). Going back to a version from before 2026-12-24 on a database without the `vector` extension needs `CREATE EXTENSION vector` by the administration role first (and an image that has pgvector). The `migrate` image bundles the schema engine at build time and downloads nothing at run time (`PRISMA_ENGINES_MIRROR` is disabled. It works without a network). `scripts/smoke-image.sh` (run by `pnpm ci:local --docker` in the private repo; the public repo has the script but not `ci:local`) checks `prisma --version` with `--network none`, a real `db push` as `ceviora_migrate`, and that `ceviora_app` can run DML but not DDL or `TRUNCATE`.

**A partial index that is built by hand before the deploy (`project_findings_open_key`)**: `prisma db push` creates an index with a plain `CREATE INDEX`, which blocks writes to `project_findings` while it is built. On a database that already has rows, build it first without blocking, so that `migrate` finds it and does nothing. Run it before running `migrate` for a version that has it in `schema.prisma`, as a role that owns the table (`ceviora_migrate`), outside a transaction. **First run `SET lock_timeout = 0;` in that session**: `ceviora_migrate` waits at most 5 s for a lock; a `CONCURRENTLY` build waits for every older transaction to end, on any table, and a `CONCURRENTLY` drop waits for every transaction that uses `project_findings`. So a sync, a re-match or the retention job running longer makes them fail with `canceling statement due to lock timeout` and leave an INVALID index. Without the limit it waits instead, and it does not hold reads or writes behind it. The other partial index, `set_components_direct`, needs none of this: `migrate` builds it in place, in about 0.3 s on 5 million rows, and writes to `set_components` wait that long.

```sql
SET lock_timeout = 0;
```

```sql
CREATE INDEX CONCURRENTLY IF NOT EXISTS project_findings_open_key
  ON project_findings ("projectId", "advisoryId", ecosystem, name, version)
  WHERE "resolvedAt" IS NULL;
-- it must be valid: a failed CONCURRENTLY build leaves an INVALID index, which is dropped and built again
SELECT indexrelid::regclass, indisvalid FROM pg_index WHERE indexrelid = 'project_findings_open_key'::regclass;
```

`indisvalid` must be `t` before `migrate` runs. When it is `f`, running the `CREATE INDEX` again does nothing (`IF NOT EXISTS` finds the INVALID index and skips it): in the same session (`lock_timeout` 0), run `DROP INDEX CONCURRENTLY IF EXISTS project_findings_open_key;`, then the `CREATE INDEX` again. Rollback: `DROP INDEX CONCURRENTLY IF EXISTS project_findings_open_key;`, after `SET lock_timeout = 0;` in that session. Nothing reads the index by name, but a version whose SQL is written for it (the follow-up change to `openFindingsOfProjects`) is slower without it, so revert that change first and drop the index afterwards. A version without the `partialIndexes` preview flag does not drop this index on `migrate`, so when rolling back to such a version the index must be dropped by hand with `DROP INDEX CONCURRENTLY`; from this version on, `migrate` drops partial indexes that are not in `schema.prisma`.

Before `migrate`, check that the index is there and valid with the read-only preflight, from a checkout of the version being deployed, with `DATABASE_URL` pointing at the production database (the `migrate` image carries only the prisma CLI and the schema, so the preflight is not part of the compose service; run it by hand): `pnpm db:preflight`. It needs `DATABASE_URL` in the environment before it starts (a value that only a `.env` file supplies is refused with exit 1, before any connection). It exits 1 when `project_findings` has rows and `project_findings_open_key` is missing, INVALID, or has a definition other than the one in `schema.prisma`, and 0 for an empty (or absent) table or a valid index. Do not run `migrate` after an exit 1.

**Assumption about the reverse proxy**: the reverse proxy does not rewrite `Host` (it passes the original Host to the app). Login compares Origin with the origin of `NEXT_PUBLIC_APP_URL` / `APP_URL`, and with Host only when neither is set: rewriting Host makes login return 403 in that case. Client IP resolution is `TRUSTED_PROXY_HOPS` (`.env.example`). The invitation link carries a secret in its query (`/teams/accept-invitation?token=...`), and the login page's `next` carries it too after a sign-in redirect: do not log the whole query for `/teams/accept-invitation` and `/login`, and drop the query from (or do not record) the Referer field for these two paths.

### Turn on the dependency check

`./ceviora setup` asks about this. With the `.env` of step 1, no advisory is downloaded and no project token can be issued. Add the switches of [Turn the checks on](./development.md#turn-the-checks-on) to `.env`, then recreate the containers (`restart` does not read `.env` again):

```bash
docker compose -f docker-compose.yml up -d
```

Then sign in, create a team, a project and a token. The first download of the advisories takes about 3 hours or more; until it is done, a check answers `stale` and exits 2.

Only npm is covered by default. For `uv.lock`, `poetry.lock` and `Cargo.lock`, also list all three in `OSV_SYNC_ECOSYSTEMS` (`npm`, `pypi` and `crates.io`, separated by commas): without it, those checks answer `stale`.

For production, read the conditions in [ADR-0023, section 4](./adr/0023-supply-chain-dependency-check.md) as well. `./ceviora setup` does not set two switches it asks for, `SUPPLY_CHAIN_RETENTION_ENABLED=true` and `USER_NOTIFICATION_RETENTION_ENABLED=true`: add them to `.env` yourself (they delete old rows).

### Turn on the vendor notices

They are off after `./ceviora setup`: no breach at a vendor is reported until you do this.

1. Set `CEVIORA_CONTACT_URL` (an https page that says who runs this crawler) and `VENDOR_INCIDENT_JOB_ENABLED=true` in `.env`, and run `docker compose -f docker-compose.yml up -d`.
2. As a `SUPER_ADMIN`, add the built-in list under Admin > Vendor catalog, and register feeds under Admin > News feeds. Only the domains listed on that screen can be registered. Checking the terms of use of each feed is up to you.
3. Each team picks the vendors it uses on the Vendors screen.

### Day-to-day commands

| What                                         | Command                                                                                                                 |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| See what is running                          | `docker compose -f docker-compose.yml ps`                                                                               |
| Read the logs                                | `docker compose -f docker-compose.yml logs -f app worker`                                                               |
| Stop, and keep the data                      | `docker compose -f docker-compose.yml down`                                                                             |
| Start again, or apply a change of `.env`     | `docker compose -f docker-compose.yml up -d`                                                                            |
| Back up the database                         | `( umask 077; docker compose -f docker-compose.yml exec -T postgres pg_dump -U ceviora -Fc ceviora > ../ceviora.dump )` |
| **Delete everything, the database included** | `docker compose -f docker-compose.yml down -v`                                                                          |

To update: take a backup, `git pull`, then steps 2 and 3 again. Keep backups outside this directory, so that no image takes them in, and keep a copy of `.env` with them: the database cannot be opened without its passwords.

### DB roles of the production-like setup (SEC-6. A different setup from dev and pilot)

- **Split into two roles** (`config/postgres/init-db-prod.sql`. It runs on the first start with an empty volume).
  - `ceviora_migrate`: the owner of the DB and of the schema `public`. `NOSUPERUSER` / `NOCREATEDB` / `NOCREATEROLE` / `NOREPLICATION` / `NOBYPASSRLS`. `prisma db push` (the compose `migrate` service) and the hand-run `CONCURRENTLY` index steps above run as this role (the `migrate` service is in the profile `migrate`, so `up` does not start it. The image is the `migrate` stage of `Dockerfile`, which has only the prisma CLI and `schema.prisma` and is not in the runtime image).
  - `ceviora_app`: the role the app uses at run time. It is not an owner, and has `SELECT / INSERT / UPDATE / DELETE` on the tables of `public` and `USAGE / SELECT` on sequences. `ALTER DEFAULT PRIVILEGES FOR ROLE ceviora_migrate` gives the same privileges on tables and sequences that `db push` creates later. It cannot do `CREATE` (tables, indexes, schemas, temp tables), `ALTER` / `DROP`, or `TRUNCATE`.
  - The bootstrap superuser (`POSTGRES_USER`) is for administration.
- **That the app needs no DDL or `TRUNCATE`** is protected by `tests/unit/scripts/app-raw-sql-no-ddl.test.ts` (it fails if the start of a raw SQL in `app/`, `lib/`, `worker.ts`, or `server.ts` is `CREATE` / `ALTER` / `DROP` / `TRUNCATE` / `COPY` / `GRANT` / `REVOKE` / `VACUUM` / `REINDEX` / `REFRESH`. `$*RawUnsafe` must have 0 uses). What was found when this was checked: the raw SQL (`$queryRaw` / `$executeRaw`) in `app/`, `lib/`, `worker.ts`, and `server.ts` was reviewed. It uses only `SELECT` / `INSERT` / `UPDATE` / `DELETE`, `pg_advisory_xact_lock`, and `set_config`, and has no `CREATE` / `ALTER` / `DROP` / `TRUNCATE` / `COPY`. **A change that breaks this premise (putting DDL or `TRUNCATE` in a new raw SQL) is moved to the `migrate` side.**
- The passwords are separate required variables: `CEVIORA_APP_DB_PASSWORD` and `CEVIORA_MIGRATE_DB_PASSWORD` (both hex, because they go into a URL). If one is empty or both have the same value, init fails and the container does not start (fail closed).
- **An existing DB (a volume created before the split. init does not run)**: **stop the app first** (changing the owner takes locks), take a `pg_dump`, and run the same SQL with the administration role. The SQL is one transaction as a whole, and if it fails nothing changes. The DB and tables that `ceviora_app` owned move to `ceviora_migrate`, and `ceviora_app` is left with DML only. It is idempotent. If `ceviora_app` owns another DB, that moves to `ceviora_migrate` too (a production-like cluster has only one).
  - **Conditions that stop it (fail closed)**: when functions owned by `ceviora_app`, `SECURITY DEFINER` functions, operators, views, triggers / rules / policies on `ceviora_app` tables, or privileges granted to PUBLIC on relations in `public` remain. After the owner moves, these run with the privileges of `ceviora_migrate`, so look at their content, remove them yourself, and run again.
  - **It also stops at the end when tables remain whose owner does not become `ceviora_migrate`** (for example, tables owned by the superuser from before `ceviora_app` was used. The next `db push` would fail with `must be owner`). Move them with `ALTER TABLE <table> OWNER TO ceviora_migrate` (`ALTER TYPE` for types, `ALTER SEQUENCE` for sequences) and run again.
  - **Administration psql (a connection to the production-like DB) needs `PGOPTIONS='-c search_path=pg_catalog,pg_temp'`** (so that the superuser does not run operators or functions planted by the role that owns `public`).
  ```bash
  ( umask 077; docker exec ceviora-postgres-prod sh -c 'pg_dump -U "$POSTGRES_USER" -Fc "$POSTGRES_DB"' > ../ceviora-before-split.dump )
  docker exec -i -e PGOPTIONS='-c search_path=pg_catalog,pg_temp' ceviora-postgres-prod \
    sh -c 'psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < config/postgres/init-db-prod.sql
  ```
  To pass `CEVIORA_MIGRATE_DB_PASSWORD` to the container, first recreate compose with the new variables (`up -d --no-deps postgres`. The volume is kept). Both passwords use only alphanumeric characters, `_`, and `-` (hex).
- Rollback: to give the owner back to `ceviora_app`, use `REASSIGN OWNED BY ceviora_migrate TO ceviora_app` (with the administration role) and return compose to the previous version. `ceviora_migrate` may stay (stop its login with `ALTER ROLE ceviora_migrate NOLOGIN`. To remove it, after returning what it owns, run `REASSIGN OWNED BY ceviora_migrate TO <target>; DROP OWNED BY ceviora_migrate; DROP ROLE ceviora_migrate`). Dev and pilot stay with one role (`init-db.sql`) and are not affected by this setup.

### Project names and volumes

- `docker-compose.yml` has `name: ceviora-prod`, and `docker-compose.pilot.yml` has `name: ceviora-pilot`. Dev (`docker-compose.dev.yml`) has **none** (otherwise, from a project named after a worktree directory, the running dev project could be operated on by name). Previously the project name for all of them was the directory name (`ceviora`), so volumes and networks could get mixed (the production-like setup and dev both pointed to `ceviora_postgres_data`).
- So that data does not move to a different volume, volume names are fixed with `name:`. The pilot uses the previous `ceviora_<volume name>` (such as `ceviora_postgres-pilot-data`). For the production-like setup, `CEVIORA_PROD_POSTGRES_VOLUME` / `CEVIORA_PROD_REDIS_VOLUME` are **required** (so that data does not silently move to an empty new volume). A new host uses `ceviora-prod_postgres_data` / `ceviora-prod_redis_data`. A **host that has been running the production-like setup under the directory-name project** should check the existing volumes with `docker volume ls`, put those names in (for example `ceviora_legacy_prod_postgres`. **Do not specify the dev volume (`ceviora_postgres_data`)**: do not run the production-like compose against the dev DB), and then run `up`. `CEVIORA_APP_DB_PASSWORD` and `CEVIORA_MIGRATE_DB_PASSWORD` are also required, and `REDIS_PASSWORD` is also required (if unset or empty, compose stops. Create them as alphanumeric values such as `openssl rand -hex 24`. After changing it, recreate redis, app, and worker). Compose builds the `DATABASE_URL` of app and `migrate` (there is no need to pass `DATABASE_URL` in env).
- Before the first `up` after changing a project name, remove the containers of the old project by container name (`container_name` is fixed, so leftover containers cause a name conflict). **Do not add `-v`. Do not use `-p ceviora ... down`** (on a host where the project name is the same as dev's, it would remove the running dev containers and network too).
  - Production-like: `docker rm -f ceviora-postgres-prod ceviora-redis-prod ceviora-app-prod ceviora-worker-prod` (the volumes are kept).
  - Cleanup of a host where all services were once brought up with `up` in dev (replica / sentinel were removed): `docker rm -f ceviora-redis-replica-1 ceviora-redis-replica-2 ceviora-redis-sentinel`, or `docker compose -f docker-compose.dev.yml up -d --remove-orphans postgres redis`. Deleting the orphaned volumes (`redis_replica1_data`, `redis_replica2_data`) comes after the User's approval.
- The compose network names are unchanged (`ceviora-network-prod` for the production-like setup). The pilot network gets the project name, so it is recreated.

### Production image layout (2026-11-10)

- The app runs on the custom server (`server.ts`: Next.js + Socket.IO). `pnpm build` runs `next build` (`.next`) and `scripts/build-server.mjs`. The latter bundles `dist/server.js` / `dist/worker.js` with esbuild and resolves the `@/` alias. node_modules stays external. The build also checks that every package left external is in `dependencies`.
- The runner stage starts `node dist/server.js`. The app files are owned by root and read-only, and the run user (nextjs) can write only `.next/cache`. Only `prisma/schema.prisma` is included for prisma (this repository has no migration files and applies with `prisma db push`), and the seed is not included. npm / npx / corepack are removed.
- **The server alone is not enough.** The workers of pillars 1 and 2 (OSV sync, re-matching, notification, retention, vendor incidents, notification retention) run only with `node dist/worker.js`. A worker container is needed. `docker-compose.yml` has a `worker` service.
  - The image is shared with `ceviora-prod-runtime:local` that `app` builds (`worker` has no `build:`. The same tag is not built twice). **Build app first** (step 2). If it does not exist, `worker` fails to start (`pull_policy: never`).
  - `x-runtime-env` (DB, Redis, `CEVIORA_CONTACT_URL`, `VENDOR_INCIDENT_JOB_ENABLED`, `APP_URL`, `SMTP_*`, `EMAIL_FROM`, the supply-chain switches and the GitHub App switch and id) is passed to both services as environment variables. The job switch of ADR-0024, `VENDOR_INCIDENT_JOB_ENABLED`, is off by default, and the worker runs the job. The same value is passed to app and worker so that they do not disagree whichever side reads it. To enable it, do not edit compose; set it to `true` in the `.env` for compose (writing it directly in the worker's environment would make it differ from app). For both switching on and returning to off, change `.env` and then recreate app and worker together with `docker compose -f docker-compose.yml up -d` without a service name (`restart` does not change the environment. Recreating only one side makes the values differ). The switch for fetching external feeds, `VENDOR_INCIDENT_FETCH_ENABLED`, is not passed from compose until the terms of each vendor have been checked. The worker does not read JWT values (checked in the `dist/worker.js` bundle), so `x-auth-env` (`JWT_*`) is received only by `app`. E-mail delivery (`SMTP_*`, `EMAIL_FROM`), the links in mails (`APP_URL`) and the opt-in jobs (`OSV_SYNC_ENABLED` with the ecosystems it mirrors, `OSV_SYNC_ECOSYSTEMS`: the whole comma-separated list of `npm` / `pypi` / `crates.io`, empty = npm; to add PyPI write `npm` and `pypi` in the list, since `pypi` alone stops the npm sync; switching PyPI on in production is the User's call (ADR-0032); the GitHub App sync runs in the same worker and shares this variable, read once at the worker's start: it reads `uv.lock` and `poetry.lock` only when `pypi` is listed, `Cargo.lock` only when `crates.io` is listed, and records `ecosystem-off` for the others (ADR-0032 section 7), so recreate the containers after changing it (`docker compose -f docker-compose.yml up -d`). When an ecosystem is first enabled, the App's checks of its lockfiles can return no findings until the first OSV sync of that ecosystem has finished (the re-match then adds them); the app lists them on the admin screen, `SUPPLY_CHAIN_*`, `GITHUB_APP_SYNC_ENABLED`) and the opt-in poll interval `GITHUB_APP_POLL_INTERVAL_MS` (milliseconds, empty = off) are read by the worker and are passed from the `.env` for compose (`GITHUB_APP_SYNC_ENABLED` is read by `app` too: while it is off, `app` refuses a manual re-fetch of the repository list with 409 `SYNC_STOPPED`): every switch is `false` and every `SMTP_*` value is empty unless you set it, and the switches are only the exact value `true`. **Only the crawler (with its daily cleanup of old news) and the notification delivery job run by default**. The GitHub App's private key (`GITHUB_APP_PRIVATE_KEY_HOST_FILE` in `.env`, the absolute path on the host: Compose mounts the file read-only; see [Connect GitHub](./github-app.md)) is passed to `worker` only, and `server.ts` refuses to start when the web process can see it. The web-side secrets of the GitHub App (`GITHUB_APP_CLIENT_SECRET`, `GITHUB_APP_WEBHOOK_SECRET*`) go to `app` only. `app` also gets `UNIFIED_RATE_LIMITING` (default `true` here; the code default is off). The retention switches (`AUDIT_LOG_RETENTION_ENABLED`, `CONTACT_DATA_RETENTION_ENABLED`, `SESSION_RETENTION_ENABLED`, `USER_NOTIFICATION_RETENTION_ENABLED`, each `false` unless `true`; the audit log periods are empty = the code default), the crawler metrics switches, the database timeouts, `GITHUB_APP_WORKFLOW_SCAN_ENABLED` and the stop switch of the supply-chain notifications `SUPPLY_CHAIN_NOTIFY_QUEUE` are passed to both services from `.env` (empty = on; since both read it, `off` stops the app queueing the notifications and the worker delivering and sweeping them: the rows stay, and when it is on again the sweep delivers the suspicious ones younger than 24 hours and closes older ones as expired). `app` alone also gets `TRUSTED_PROXY_HOPS` (default 0), the CI check slots per instance `CI_CHECK_MAX_CONCURRENCY` (empty = 4; set it before scaling out, well below the connection pool `DATABASE_CONNECTION_LIMIT`, default 25; compose does not pass that name, so the pool here is 25; the app logs a warning at start when the slots are more than half of the pool), `WS_RATE_LIMIT_*`, `RATE_LIMIT_REDIS_COMMAND_TIMEOUT_MS` (how long a rate limiter or the account lockout waits for one Redis reply: 50 to 5000 ms, default 300; it also caps the wait for each client's first connection, so the first check after a start may wait up to this for the connection and then up to this again for the reply), `METRICS_SCRAPE_TOKEN*`, `JWT_KEY_ID` and `CEVIORA_DEFAULT_LOCALE` (the language of the screens for a browser that has not chosen one). **The app port is published on loopback by default** (`APP_PUBLISH_ADDRESS` defaults to `127.0.0.1`), so a reverse proxy on the same host reaches it as it is. Only to let a proxy on another host in, set `APP_PUBLISH_ADDRESS` to the address of the interface that only that proxy can reach. With `0.0.0.0`, a client that connects to the port directly can send its own `X-Forwarded-For`, and Docker's published ports do not pass through ufw. The names compose deliberately does not pass (`DEV_AUTH_BYPASS`, `EMAIL_DEV_TRANSPORT`, `VENDOR_INCIDENT_FETCH_ENABLED`) and the three read in another form are listed with a reason in `scripts/env-example-exempt.txt`.
  - There is no HTTP, so the HEALTHCHECK of the image is not used, and the compose healthcheck runs `node dist/worker-healthcheck.js`. The worker updates a heartbeat file (`WORKER_HEARTBEAT_FILE`, default `/tmp/ceviora-worker.heartbeat`) every 15 seconds, and if it is older than 60 seconds (or missing), the check exits 1. A worker whose event loop has stopped becomes unhealthy. It does not check whether the worker is connected to BullMQ.
  - `stop_grace_period: 60s` (to let the jobs that are running finish). On SIGTERM the worker stops taking jobs, waits for the running ones for up to 50 seconds, closes the database and exits; a job that is cut off is started again after 30 to 60 seconds. The server does the same with a limit of 8 seconds (`app/lib/shutdown.ts`), but it waits only for jobs of its own (none in this compose file): HTTP requests that are being answered and Socket.IO connections are cut off. Under another orchestrator, give the worker at least 60 seconds as well.
- **The crawler (the RSS scheduler and worker) runs only in the worker.** So that parsing an RSS sync (about 0.3 seconds for 8 MiB) does not run on the same event loop as the API / Socket.IO, `app` in `docker-compose.yml` sets `ENABLE_CRAWLER_WORKER=false` and `ENABLE_SCHEDULER=false`.
  - With `ENABLE_CRAWLER_WORKER=false`, `server.ts` does not start the crawler worker, and the startup check follows that (a component that was disabled is not counted as a failure. `startCrawlerComponents`). If both are false, one warn is logged at startup: "this process does not crawl. A `worker.ts` process is needed".
  - `worker.ts` does not read `ENABLE_CRAWLER_WORKER` and always starts the crawler worker. The scheduler follows `ENABLE_SCHEDULER`.
  - Only `true` / `false` are valid values. Unset means true. **With `NODE_ENV=production`, an invalid value (such as `0` or `no`) is treated as false and an error is logged** (fail-closed. In other environments a warn is logged and it is treated as true).
  - Dev is unchanged (both unset. Both `ceviora-dev` and `ceviora-worker-dev` run the crawler, and duplicate schedulers are prevented by enqueue deduplication).
  - **`app` starts `worker` with `depends_on`** (so `up -d app` does not leave a stack with no crawler). However, `app` does not stop even if `worker` is unhealthy, so check the health of `ceviora-worker-prod` with `docker compose ps`. If you remove the two lines from `app`, `app` runs the crawler (in that case it duplicates the worker's crawler, but deduplication prevents problems). After switching, run `docker compose up -d app worker`.
  - **Rollback (return to before this setup was introduced)**: after reverting the change, run `docker compose up -d --remove-orphans` to remove the `worker` container that compose no longer has.
- Environment variables required to start:
  - `NODE_ENV=production` (anything other than `development` / `test` is treated as production, and the checks stop startup)
  - `DATABASE_URL`
  - Redis: `REDIS_HOST` / `REDIS_PORT` / `REDIS_PASSWORD` (the production-like compose requires `REDIS_PASSWORD` and passes the same value to redis with `--requirepass`). The Socket.IO adapter, `/api/health`, BullMQ, and the rate limiter all go through `resolveRedisConnection()` in `lib/config/redis.config.ts`, and `REDIS_URL` takes priority if present (if the URL has no password, `REDIS_PASSWORD` is used). Compose does not put a password in `REDIS_URL` and passes `REDIS_PASSWORD` separately (so that `/`, `#`, `?`, and `%` in the password do not break the URL).
  - `JWT_SECRET`: at least 32 characters and not a placeholder (such as `change-me`). It is checked in `app/lib/auth/jwt-key-policy.ts`, and startup is refused if it is not met.
- The build needs no secrets. The JWT key is checked on first use.
- Node.js 25 and later do not bundle corepack, so pnpm is installed with `npm install -g`.
- How to check:
  - The `server-start` step of the local gate starts `node dist/server.js` in production mode with throwaway values every time.
  - The check of the image itself (docker build -> `trivy image` -> starting the server and worker containers) is done with `scripts/smoke-image.sh` (`pnpm ci:local --docker` in the private repo. The public repo has no `ci:local`). Always attach it to a PR that changes the Dockerfile, dependencies, or the startup path.

### Distributing an image you built

The image contains third-party software under licenses with conditions on redistribution: npm packages such as libvips
(LGPL-3.0-or-later, with cairo under MPL-1.1) and elkjs (EPL-2.0), and the operating system layer of the base image (Alpine
packages, some under GPL-2.0, such as busybox). If you give the image to others, include the license texts, and provide the
corresponding source of the versions in the image (with the image, or by a written offer that keeps it available, as the
licenses require). `scripts/license-exceptions.json` covers the npm production dependencies only, not the operating system
layer. The image carries `LICENSE` and `THIRD_PARTY_NOTICES.md` at `/app`: the compiled code includes code under BSD-2-Clause
(the CVSS v4.0 calculator of FIRST), whose notice must travel with a binary form; keep both files when you repackage the image.

If you run an instance for other people, see [Privacy notes for operators](./operator-privacy.md): what it stores, how long, and what it sends out.

### The first user (production-like setup)

`./ceviora setup` makes this user for you. Without Node.js on the host, the `tools` service does the same by hand. Build it first, so that it matches the version you run:

```bash
docker compose -f docker-compose.yml --profile tools build --pull --no-cache tools
docker compose -f docker-compose.yml --profile tools run --rm tools scripts/user-create.ts admin@example.com --name 'First Admin' --role SUPER_ADMIN --apply
```

`audit_logs` then names the container as the operator. The `tools` image holds the whole source: do not push it to a registry. The rest of this section uses Node.js on the host.

A new deployment has no account: the seed refuses to run in production, there is no registration screen, and an invitation needs an existing account. Make the first `SUPER_ADMIN` from a checkout of this repository (the image does not ship `scripts/`), with `DATABASE_URL` pointing at the deployment's database (the `ceviora_app` URL, reachable from where you run it; the compose file publishes PostgreSQL on 127.0.0.1 only, so use an SSH tunnel or run it on the host). The command is a dry run until you add `--apply`, and it prints only the host and name of the database:

The first line asks for the URL without showing it, so that it is not in the shell history: `postgresql://ceviora_app:<password>@127.0.0.1:35432/ceviora`, with the value of `CEVIORA_APP_DB_PASSWORD`. The first `user:create` is the dry run; the second one asks for the password of the new user twice.

```bash
pnpm install --frozen-lockfile
(
  printf 'DATABASE_URL: '; read -rs DATABASE_URL || exit 1; echo; export DATABASE_URL
  pnpm -s user:create admin@example.com --name 'First Admin' --role SUPER_ADMIN &&
  pnpm -s user:create admin@example.com --name 'First Admin' --role SUPER_ADMIN --apply
)
```

- The password is never an argument or an environment variable (a shell history and `ps` would keep it). At a terminal it is asked twice without echo; from a pipe it is the first line of standard input (`pass show ceviora/admin | pnpm -s user:create ... --apply`). It must satisfy the password policy of the app (12 or more characters with an upper-case letter, a lower-case letter, a digit and a symbol).
- The address is stored as you type it: log in with exactly the same letters. An address that already exists in another letter case, or as a deleted account, is refused. The user is created with a verified address, so the user can accept invitations and receive e-mail notifications.
- The change is recorded in `audit_logs` (`user.create`, with the operator's OS user and host; neither the address nor the password is recorded). Exit code 0 on success, 1 on an error.
- `--apply` takes `DATABASE_URL` from the environment only (not from a `.env` file), and refuses a URL whose target cannot be told for certain: percent-encode the symbols of the password, and put the host and the port after the `@`. The address is an argument, so the shell history and `ps` have it.
- After the first login, an administrator creates the team on the screen (the `ADMIN` and `SUPER_ADMIN` roles can). Make an account for everyone else with the same command first (the role is `USER` by default), then invite them. Use `pnpm -s user:role <email> <role> --apply` to change the role of an existing user. Run both inside parentheses as above, after entering `DATABASE_URL`: outside them `--apply` is refused, and a dry run reads the database of the `.env` file.
- If you made one by mistake, lower its role with `pnpm -s user:role <email> USER --apply`, inside the parentheses in the same way, and check that the `database:` line names the deployment's database. There is no command that deletes an account: disabling the row is the database administrator's work, and its id is the `resourceId` of `user.create` in `audit_logs`.

### Stopping an account

There is no screen or command for this. As the database administrator, run this SQL on the deployment's database, with the address of the account in both places. Each `UPDATE` prints how many rows it changed: the first one must say 1.

```sql
BEGIN;
UPDATE users
   SET "lockedUntil" = '2999-12-31',
       "failedLoginAttempts" = 0,
       "tokensValidAfter" = now() AT TIME ZONE 'utc'
 WHERE email = 'person@example.com';
UPDATE sessions
   SET "isActive" = false,
       "revokedAt" = now() AT TIME ZONE 'utc'
 WHERE "userId" = (SELECT id FROM users WHERE email = 'person@example.com')
   AND "revokedAt" IS NULL;
COMMIT;
```

- It refuses new logins, ends the sessions and the access tokens issued so far, and keeps the account's data. A live-update connection that is already open is not closed by it: restart the application to close those too.
- `"failedLoginAttempts" = 0` is part of it: a lock with 5 or more failed logins and 15 minutes or less left is read as one that wrong passwords caused, and that one does not end sessions ([ADR-0027](./adr/0027-session-refresh.md)).
- It does not stop notifications or project tokens. While the person is a member of a team, they still get its e-mails, and messages still go to the Slack and webhook addresses they set. Remove them from every team on the screen as well (the last OWNER cannot be removed: make someone else OWNER first), and revoke the project tokens they made or may have copied.

To let the person log in again, run this. The old sessions stay ended.

```sql
UPDATE users
   SET "lockedUntil" = NULL,
       "tokensValidAfter" = now() AT TIME ZONE 'utc'
 WHERE email = 'person@example.com';
```

## Troubleshooting

### Port conflicts

If you see port conflict errors:

1. Check which process is using the port: `lsof -i :PORT`
2. Either stop the conflicting service or change the port on the left under `ports:`: in `docker-compose.dev.yml` for development, in `docker-compose.yml` for a deployment. `./ceviora setup` works with the default ports only: after changing one, follow [Production Deployment](#production-deployment) by hand. For the demo, use `./ceviora demo --port 18080`

### Database connection issues

1. Ensure PostgreSQL container is healthy: `docker ps`
2. Check DATABASE_URL in `.env` file
3. Verify the database exists and accepts the connection: `docker exec ceviora-postgres psql -U ceviora -d ceviora_dev -c "SELECT current_database();"` (no extension is needed; `SELECT * FROM pg_extension;` lists what is installed)

### Permission issues

If you encounter permission errors:

1. Ensure scripts are executable: `chmod +x scripts/*.sh`
2. Check Docker daemon is running with proper permissions

### Memory issues

If containers are running out of memory:

1. Increase Docker Desktop memory allocation
2. Check for memory leaks in the application
3. Monitor with: `docker stats`

The worker container (`node dist/worker.js`) reads each customer lockfile of the GitHub App sync in a worker thread with
its own heap limit (`PARSE_HEAP_MB` = 192 MB old generation + 32 MB young generation, `app/lib/github-app/lockfile.ts`).
Up to two syncs run at once, so parsing uses at most 2 x 224 MB = 448 MB on top of the worker's own use (about 200 MB):
give the worker at least 1 GB of memory (`docker-compose.yml` sets 1G). A lockfile that needs more than that heap is reported as
`unsupported-lockfile`, and the worker keeps running. `dist/lockfile-parse-thread.js` must sit next to `dist/worker.js`
(`pnpm build:server` writes both).

## Environment Variables

Key environment variables (`.env.example` describes most of the others):

- `DATABASE_URL`: PostgreSQL connection string
- `REDIS_URL`: Redis connection string
- `APP_URL`: the origin the app is opened at (required by `docker-compose.yml`)
- `JWT_SECRET`: JWT signing secret
- `NODE_TLS_REJECT_UNAUTHORIZED`: must not be `0` in production; the server and the worker refuse to start when it turns TLS certificate verification off outside development.

## Pilot PostgreSQL image

The pilot has the same shape as dev: it mounts `config/postgres/init-db.sql`, and the app connects as `ceviora_app` (`PILOT_APP_DB_PASSWORD`, required). `PILOT_POSTGRES_PASSWORD` is for the administration superuser `ceviora`. The pilot Redis authenticates with `PILOT_REDIS_PASSWORD` (required. Alphanumeric. The same value goes into `--requirepass` and into `REDIS_PASSWORD` of app-pilot. It does not go into `REDIS_URL`. After changing it, recreate redis-pilot and app-pilot). Also set `PILOT_JWT_SECRET` (`openssl rand -hex 32`) unless you use `JWT_PRIVATE_KEY_FILE`: Compose says nothing while it is missing, but the app does not start. Compose also mounts `.env.pilot` as the `.env.local` of the app: create it first, even empty, or Docker makes a directory of that name. The pilot has no real data (checked 2026-11-13), so no migration is needed. When a volume with data is carried over in the future, prepare a separate procedure that moves the role and owner before changing compose (`scripts/dev-db-migrate-role.sh` is dev only and is not used. If only compose is changed first, the app cannot connect).

The PostgreSQL in `docker-compose.pilot.yml` changed from `postgres:16-alpine` (musl) to `pgvector/pgvector:pg16` (Debian / glibc). The C library is different, so the collation order changes. When carrying over an existing `postgres-pilot-data` volume, run the following once after the first start (not needed for a newly created volume).

```bash
docker exec ceviora-postgres-pilot psql -U ceviora -d ceviora_pilot -c 'REINDEX DATABASE ceviora_pilot;'
```

The host port is 127.0.0.1:35434 (separate from 35433 of dev and 35432 of `docker-compose.yml`).

## Pilot monitoring (Prometheus): checking images and alerts

View Prometheus (metrics and alert rules) in its own UI at http://127.0.0.1:39091. From another machine, use `ssh -L 39091:127.0.0.1:39091 <host>`. Prometheus has no authentication, so never expose it beyond loopback. The pilot ships no dashboard; to get graphs, run your own Grafana on the same host with host networking (or reach Prometheus through an ssh tunnel) and point its Prometheus data source at http://127.0.0.1:39091; bind that Grafana to loopback too (`GF_SERVER_HTTP_ADDR=127.0.0.1`) and change its admin password first, because with host networking its default listen address is reachable from the network. The Prometheus listen address must stay 127.0.0.1 (it has no authentication, and the lifecycle API is enabled). A host that was started with the old setup (which had Grafana) first removes the leftover container with `docker rm -f ceviora-grafana-pilot` (see the project notes above).

`prom/prometheus` in `docker-compose.pilot.yml` is pinned by version and digest (`<tag>@sha256:...`), not `latest` (SEC-2). When raising a version, choose a version that has been public for at least 2 weeks, run `docker pull`, then run `trivy image --severity HIGH,CRITICAL --ignore-unfixed` and write the counts in the PR. Prometheus scrapes `/api/metrics` of `127.0.0.1:33001` (app-pilot) on the host network with the token in `METRICS_SCRAPE_TOKEN_HOST_FILE` (it does not scrape dev's 33000). In a PR that changes `config/prometheus-*.yml`, as a step outside the gate, run the following 2 commands with the pinned image (`<image>`) and write the RC in the PR body (CRO-2. `--network none` keeps it from going outside. `/dev/null` is added to the token mount so that `credentials_file` can be read).

```bash
docker run --rm --network none --entrypoint promtool \
  -v "$PWD/config/prometheus-pilot.yml:/etc/prometheus/prometheus.yml:ro" \
  -v "$PWD/config/prometheus-supply-chain-alerts.yml:/etc/prometheus/rules/supply-chain-alerts.yml:ro" \
  -v "$PWD/config/prometheus-news-alerts.yml:/etc/prometheus/rules/news-alerts.yml:ro" \
  -v /dev/null:/etc/prometheus/metrics-scrape-token:ro \
  <image> check config /etc/prometheus/prometheus.yml
docker run --rm --network none --entrypoint promtool \
  -v "$PWD/config/prometheus-supply-chain-alerts.yml:/r/a.yml:ro" \
  -v "$PWD/config/prometheus-news-alerts.yml:/r/b.yml:ro" \
  <image> check rules /r/a.yml /r/b.yml
```

After starting, check at 127.0.0.1:39091 that `/api/v1/targets` (health is up), `/api/v1/rules` (the number of rules and the health of `CevioraRefreshTokenReuseReview`), and `/api/v1/query` (`ceviora_auth_refresh_total` and the 30-day reuse expression do not return an error) work.

If Prometheus cannot scrape `/api/metrics` (401): `GET /api/metrics` returns 401 without `Authorization: Bearer <token>` (`METRICS_SCRAPE_TOKEN` / `METRICS_SCRAPE_TOKEN_FILE`) or an ADMIN session. The `ceviora-app` job of `config/prometheus-pilot.yml` sends the token file (`/etc/prometheus/metrics-scrape-token` inside the container). Create one file, which compose mounts into both the app and Prometheus (a missing file fails `up`):

```bash
openssl rand -hex 32 | tr -d '\n' > config/metrics-scrape-secret
chmod 0644 config/metrics-scrape-secret   # Prometheus runs as nobody and must read it; restrict the parent directory instead
```

Rotating the scrape token: the app accepts the previous token as well as the current one (`METRICS_SCRAPE_TOKEN_PREVIOUS_FILE` or `METRICS_SCRAPE_TOKEN_PREVIOUS`; the file wins; at least 32 characters, else it is ignored; ignored when no current token is set), but only until `METRICS_SCRAPE_TOKEN_PREVIOUS_EXPIRES_AT` (ISO 8601, in the future and at most 7 days ahead; missing, invalid, past or too distant = the previous token is dropped; a date further than 7 days away is only dropped until it comes within 7 days and does not disable the previous token for good, so to disable it remove the file and the date). Values are read on first use, so the app needs a restart, and scraping fails while the app restarts (no authentication 401 in between, but no data either). In this pilot Prometheus and the app share one token file, so overwriting that file with `>` and recreating app-pilot once is enough; the previous token is for a setup where Prometheus keeps a separate copy. Steps (compose passes the previous token as a file, `METRICS_SCRAPE_TOKEN_PREVIOUS_HOST_FILE`, and the expiry date):

```bash
# (1) old value to the previous file, expiry date within 7 days
cp config/metrics-scrape-secret config/metrics-scrape-secret-previous
export METRICS_SCRAPE_TOKEN_PREVIOUS_HOST_FILE=$PWD/config/metrics-scrape-secret-previous
export METRICS_SCRAPE_TOKEN_PREVIOUS_EXPIRES_AT=$(date -u -d '+2 days' +%FT%TZ)
# (2) new value: write a temporary file and replace with mv, then recreate the app
openssl rand -hex 32 | tr -d '\n' > config/metrics-scrape-secret.new && chmod 0644 config/metrics-scrape-secret.new
mv config/metrics-scrape-secret.new config/metrics-scrape-secret
docker compose -f docker-compose.pilot.yml up -d app-pilot
# (3) Prometheus reads the new file (the mount follows the replaced file only after a restart)
docker compose -f docker-compose.pilot.yml restart prometheus-pilot
sha256sum config/metrics-scrape-secret   # compare with the next line (do not print the value)
docker exec ceviora-prometheus-pilot sha256sum /etc/prometheus/metrics-scrape-token
# check at 127.0.0.1:39091 /api/v1/targets that the job is up
# (4) remove the previous token, recreate the app, and check /api/v1/targets again (the old value must now get 401)
unset METRICS_SCRAPE_TOKEN_PREVIOUS_HOST_FILE METRICS_SCRAPE_TOKEN_PREVIOUS_EXPIRES_AT
rm config/metrics-scrape-secret-previous
docker compose -f docker-compose.pilot.yml up -d app-pilot
```

### Policy for updating pilot images, and rollback

- Triggers for an update: a monthly review, and when a fix for a High is released. The chosen version is one that has been public for at least 2 weeks. However, in relation to the policy of using base images updated within 30 days, while a pinned version stays older than 30 days, write the reason and a deadline in tracked.
- Always change the tag and the digest at the same time, and after `docker pull` check that the digest of `docker inspect --format '{{index .RepoDigests 0}}' <tag>` matches.
- The target is prometheus (grafana was removed from the pilot on 2026-11-22; mailhog of the pilot was deleted on 2026-11-21, because `SMTP_HOST` was not wired and nobody used it. If the pilot needs a mail sink, a maintained image is added with the User's approval). postgres (`pg16`) and redis (`7-alpine`) are tags that follow a major version and are not pinned, so as to receive patch updates (when raising the major version, a separate migration procedure is made).
- Rollback: `git revert` only returns the compose image, and the content of volumes is not restored. Do not go back to an older version; fix forward with the pinned version.
