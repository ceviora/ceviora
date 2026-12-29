English | [日本語](./development.ja.md)

# Develop Ceviora

You do not need this section to use Ceviora. The steps below run it from source, to change Ceviora itself.

Requirements: Node.js (the version in [`.nvmrc`](../.nvmrc); `engines` in `package.json` lists the supported range: 22.23.4, 24.22.1 or 26.15.1 and later in each line, because of security fixes; use the latest release of the line), pnpm 10 (`npm install -g pnpm@10`), PostgreSQL 16 (no extension is needed) and Redis (`docker-compose.dev.yml` starts both), and Docker with Docker Compose if you use that file.

```bash
git clone https://github.com/ceviora/ceviora
cd ceviora
pnpm install

cp .env.example .env
```

In `.env`, set random values for `POSTGRES_PASSWORD`, `CEVIORA_APP_DB_PASSWORD` and `REDIS_PASSWORD` (for example `openssl rand -hex 24`) and use `CEVIORA_APP_DB_PASSWORD` as the password in `DATABASE_URL`. Replace every `change-in-production` placeholder of the secrets (`JWT_SECRET`, `JWT_REFRESH_SECRET`) with its own random value of at least 32 characters (`openssl rand -hex 32`). The server rejects a placeholder or a short `JWT_SECRET` / `JWT_REFRESH_SECRET`, and the other secrets deserve the same care. Never commit `.env`.

```bash
docker compose -f docker-compose.dev.yml up -d postgres redis
pnpm db:generate
pnpm db:push
pnpm db:seed
```

`pnpm db:seed` is for development only: it adds sample data and development users, with the passwords of `SEED_ADMIN_PASSWORD` and `SEED_USER_PASSWORD`, or else generated ones in `.env.seed.local` (mode 600, git-ignored). PostgreSQL listens on 127.0.0.1:35433 and Redis on 127.0.0.1:36379.

Then start the app, which opens at http://localhost:33000, and, in a second terminal, the background jobs with `pnpm worker:dev`:

```bash
pnpm dev
```

Open it as `localhost`. Under another address, `127.0.0.1` included, you cannot sign in to the development server until `ALLOWED_DEV_ORIGINS` and `APP_URL` in `.env` allow it (`.env.example` describes both).

`pnpm dev` listens on every network interface, so others on the same network can open it. To keep it to this machine, set `BIND_HOST=127.0.0.1` in `.env`.

The port of the app is `PORT` (33000 by default). The ports of PostgreSQL and Redis are in the compose file: when you change them there, change `DATABASE_URL` and `REDIS_URL` in `.env` too.

The seed's `admin@ceviora.local` is an `ADMIN`. The vendor catalog, manual incidents and the news feeds need a `SUPER_ADMIN`, and that role is given on the command line, with `DATABASE_URL` pointing at the environment's database. Without `--apply` a command only shows what would change. `--apply` takes `DATABASE_URL` from the environment only, never from `.env` by itself. For the development database, read `.env` into a subshell first (for a deployment, see [`docs/docker.md`](./docker.md)):

```bash
( set -a; . ./.env; set +a; pnpm -s user:role admin@ceviora.local SUPER_ADMIN --apply )
```

Or make a new one (the password is asked for twice):

```bash
( set -a; . ./.env; set +a; pnpm -s user:create you@example.com --role SUPER_ADMIN --apply )
```

A production deployment has no seed and no sign-up screen, so `pnpm user:create` is how its first user is made (see [`docs/docker.md`](./docker.md)). That user signs in, creates the team, and adds the others: each needs an account made the same way before they can be invited.

### Turn the checks on

Apart from the news crawler (it fetches only the feeds a `SUPER_ADMIN` registers, and deletes news older than 90 days and suspected vendor breaches older than 365 days) and the delivery of notifications, every job that downloads data, sends something or deletes rows is off until you turn it on. With `.env` as copied, the screens work, but no advisory is downloaded, no project token can be issued and nothing is notified. To use the dependency check, set these in `.env`:

```dotenv
UNIFIED_RATE_LIMITING=true                # the write limit of the management API
SUPPLY_CHAIN_TOKEN_ISSUE_ENABLED=true     # issue project tokens for CI
OSV_SYNC_ENABLED=true                     # mirror the OSV advisories (npm unless OSV_SYNC_ECOSYSTEMS says otherwise)
SUPPLY_CHAIN_REMATCH_ENABLED=true         # match new advisories against projects that were checked earlier
SUPPLY_CHAIN_FINDING_NOTIFY_ENABLED=true  # tell the team about findings
```

Then add the time you turn the notices on. Older findings are not notified, so that they are not sent all at once:

```bash
printf '\nSUPPLY_CHAIN_FINDING_NOTIFY_SINCE=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >> .env
```

Then restart both `pnpm dev` and `pnpm worker:dev`.

While it is missing, or has no time zone (`Z` or `+09:00`), no finding is notified. The overview and the inbox say when the notices or the vendor check are off, or when no source of vendor breaches could be read, and the worker names what is off in its log when it starts.

1. Wait for the first import. npm has about 230,000 records and takes about 10 runs, 15 minutes apart: **about 3 hours or more**. You can create the project and the token meanwhile. Until it is done, a check answers `stale` and exits 2, so that an empty result is not mistaken for a clean one. An `ADMIN` or a `SUPER_ADMIN` sees the progress under Admin > OSV sync status.
2. Create a project, issue a token on its Tokens tab, and check a repository:

   ```bash
   cd /path/to/your/repository
   CEVIORA_URL=http://localhost:33000 CEVIORA_TOKEN=<the token> node /path/to/ceviora/cli/ceviora-check.mjs --ref main --commit "$(git rev-parse HEAD)"
   ```

3. For the vendor notices, a `SUPER_ADMIN` adds the built-in catalog under Admin > Vendor catalog and registers news feeds under Admin > News feeds (this needs `CEVIORA_CONTACT_URL`, and only the domains listed on that screen can be registered). Each team then picks its vendors on the Vendors screen, and `VENDOR_INCIDENT_JOB_ENABLED=true` starts the matching.

The other switches (the GitHub App, Slack and webhook delivery, and the retention jobs that delete old rows) are described in [`.env.example`](../.env.example). Before you turn the switches on in production, read the conditions in [ADR-0023, section 4](./adr/0023-supply-chain-dependency-check.md) and [ADR-0024](./adr/0024-saas-vendor-ci-config-repo-scan.md).

### Tests and build

```bash
pnpm typecheck
pnpm typecheck:server
pnpm typecheck:full
pnpm lint
pnpm exec vitest run
pnpm test:e2e
pnpm build
pnpm start
```

`pnpm test:e2e` also needs a running app, the Playwright browsers and a Redis that is not the development one: see [`e2e/README.md`](../e2e/README.md).

Tests under `tests/integration/**/*.db.test.ts` run against a real PostgreSQL. They read the `*_IT_DATABASE_URL` variables (for example `SUPPLY_CHAIN_IT_DATABASE_URL`), which must point at a throwaway database. [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) shows a complete setup.

The stack (versions are in `package.json`): Next.js 16 (App Router, React Server Components) with a custom server (`server.ts`: Node `http`, Next.js and Socket.IO), React 19, TypeScript, Tailwind CSS 4; a worker (`worker.ts`) on BullMQ and Redis; Prisma 7 with PostgreSQL 16; Zod for input validation; Vitest and Playwright for tests.
