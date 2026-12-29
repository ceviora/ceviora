# Production Dockerfile
# Node.js 26 LTS (Lithium) on Alpine 3.24
FROM node:26.15.1-alpine3.24 AS base

# Security hardening - update all packages. Docker reuses this layer while the text and the base image are the same, however
# old the packages in it are: build an image to deploy or publish with `--pull --no-cache` (docs/docker.md)
RUN apk update && apk upgrade --no-cache

# Install dependencies only when needed
FROM base AS deps
# Install required packages with security updates
RUN apk update && apk upgrade --no-cache && \
    apk add --no-cache libc6-compat

# Install pnpm
RUN npm install -g pnpm@10.13.1 && npm cache clean --force

WORKDIR /app

# Copy package files
# --ignore-scripts: postinstall runs `prisma generate`, which needs prisma/ and the prisma CLI (a devDependency)
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --prod --ignore-scripts

# Rebuild the source code only when needed
FROM base AS builder
RUN npm install -g pnpm@10.13.1 && npm cache clean --force

WORKDIR /app

COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --ignore-scripts

COPY . .

# Generate Prisma client (Prisma 7: written to lib/generated/prisma, configured by prisma.config.ts)
RUN pnpm db:generate

# Build the application: `next build` (.next) + the custom server / worker bundles (dist/, scripts/build-server.mjs)
ENV NEXT_TELEMETRY_DISABLED=1
RUN pnpm build && rm -rf .next/cache

# One-off schema push (`prisma db push`) with the owner database role (docker-compose.yml, service `migrate`). Not part of the
# runtime image: it carries the prisma CLI (a devDependency) and the schema only, and the app never gets DDL rights.
# The schema engine (a binary) is fetched at BUILD time by the postinstall of @prisma/engines (`pnpm rebuild`, the same
# source as a normal `pnpm install`) and stays in the image; at run time the mirror is pointed nowhere, so a container
# never downloads anything (it also works with no route to the internet).
# All devDependencies are installed (the prisma CLI imports @next/env through prisma.config.ts); narrowing them needs
# `pnpm deploy`, which this single-package repository does not use. The files stay owned by root (read-only for `node`).
FROM base AS migrate
RUN npm install -g pnpm@10.13.1 && npm cache clean --force
WORKDIR /app
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --ignore-scripts && pnpm rebuild @prisma/engines prisma
COPY prisma.config.ts ./
COPY prisma/schema.prisma ./prisma/schema.prisma
ENV PRISMA_ENGINES_MIRROR=http://127.0.0.1:9 \
    CHECKPOINT_DISABLE=1 \
    PRISMA_HIDE_UPDATE_MESSAGE=1
USER node
CMD ["pnpm", "exec", "prisma", "db", "push"]

# Operator tools (docker-compose.yml, profile `tools`; docker-compose.demo.yml): the scripts that make the first
# SUPER_ADMIN (`scripts/user-create.ts`) and the demo data (`scripts/demo/seed-demo.ts`). They create accounts, so they are not
# in the runtime image above (nothing the server runs may create one). It is the builder stage with the sources, run as
# the unprivileged `node` user, started by hand with `docker compose run`, and never as a service.
FROM builder AS tools
USER node
ENTRYPOINT ["node_modules/.bin/tsx"]

# Production image, copy all the files and run next
FROM base AS runner
WORKDIR /app

# Final security update for production image.
# npm / npx / corepack are not used at runtime (the app starts with `node dist/server.js`); removing them drops the
# vulnerable packages bundled with npm (brace-expansion, undici) from the image.
RUN apk update && apk upgrade --no-cache && \
    rm -rf /var/cache/apk/* && \
    rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1

# Create a non-root user
RUN addgroup --system --gid 1001 nodejs
RUN adduser --system --uid 1001 nextjs

# Copy necessary files
# The app runs on the custom server (server.ts -> dist/server.js: Next.js + Socket.IO), not on `output: standalone`.
# Runtime packages come from the production-only install (deps stage); the bundles keep node_modules external.
# Application files stay owned by root (read-only for the runtime user, SEC-2). Only .next/cache, which Next.js
# writes at runtime, belongs to the runtime user. Only prisma/schema.prisma is shipped: the seeds create development users.
COPY --from=deps /app/node_modules ./node_modules
COPY --from=builder /app/package.json /app/next.config.mjs ./
COPY --from=builder /app/public ./public
COPY --from=builder /app/.next ./.next
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/prisma/schema.prisma ./prisma/schema.prisma
# The license of this code and the notices of the third-party code compiled into .next / dist (BSD-2-Clause asks the
# binary form to carry them; LCC-1 of feat/advisory-severity-compute)
COPY --from=builder /app/LICENSE /app/THIRD_PARTY_NOTICES.md ./
RUN mkdir -p .next/cache && chown nextjs:nodejs .next/cache

USER nextjs

EXPOSE 33000

ENV PORT=33000
ENV HOSTNAME="0.0.0.0"

# Health check (uses PORT so it follows a changed port). Run the worker with `--no-healthcheck`: it has no HTTP.
HEALTHCHECK --interval=30s --timeout=3s --start-period=20s --retries=3 \
  CMD node -e "require('http').get('http://127.0.0.1:' + (process.env.PORT || 33000) + '/api/health', (res) => { process.exit(res.statusCode === 200 ? 0 : 1); }).on('error', () => process.exit(1))" || exit 1

# Worker (optional, see docs/docker.md): the same image with `node dist/worker.js` and `--no-healthcheck`
CMD ["node", "dist/server.js"]
