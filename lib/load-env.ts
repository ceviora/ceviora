/**
 * Loads .env files for processes that run outside Next.js (server.ts, worker.ts, scripts).
 *
 * Import this module FIRST: modules such as the report generator read process.env at import time.
 * Prisma 6 loaded .env as a side effect of importing @prisma/client; Prisma 7 no longer does, so the
 * custom server must load it explicitly. @next/env applies the same files and precedence as Next.js
 * (.env.$(NODE_ENV).local, .env.local, .env.$(NODE_ENV), .env) and never overrides variables that are
 * already set in the environment.
 */
import { loadEnvConfig } from '@next/env';

loadEnvConfig(process.cwd(), process.env['NODE_ENV'] !== 'production');
