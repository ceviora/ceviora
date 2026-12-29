import { loadEnvConfig } from '@next/env';
import { defineConfig } from 'prisma/config';

// Prisma 7 から CLI は .env を自動で読まない。アプリ（Next.js / lib/load-env.ts）と同じファイルと優先順位で読む。
loadEnvConfig(process.cwd(), process.env['NODE_ENV'] !== 'production');
// generate は DB に接続しないため、DATABASE_URL が無い環境（CI の generate など）でも失敗させない。
export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
    seed: 'tsx prisma/seed.ts',
  },
  datasource: {
    url: process.env['DATABASE_URL'] ?? '',
  },
});
