// 開発サーバーを localhost 以外（LAN の IP など）から開くときに許可するホスト（カンマ区切り）。
// Next.js 16 は既定で cross-origin からの開発用リソース（/_next/*、HMR）を拒否し、その場合は JS が届かず
// 画面が「初期化中」のまま止まる。本番（next start / dist/server.js）には影響しない。
// 指定したときは localhost / 127.0.0.1 も必ず含める。リストに無いと、localhost で開いた画面が
// 「HMR hash mismatch」で無限にリロードする（2026-11-10 に確認）。
const extraDevOrigins = (process.env['ALLOWED_DEV_ORIGINS'] ?? '')
  .split(',')
  .map(origin => origin.trim())
  .filter(Boolean);
const allowedDevOrigins =
  extraDevOrigins.length > 0
    ? [...new Set(['localhost', '127.0.0.1', ...extraDevOrigins])]
    : [];

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  ...(allowedDevOrigins.length > 0 ? { allowedDevOrigins } : {}),
  experimental: {
    // workerThreads disabled due to DataCloneError with Redis retryStrategy functions
    // See: https://github.com/vercel/next.js/issues/69096
    workerThreads: false,
    // Turbopack's on-disk dev cache (default on in Next.js 16) left the dev server and the browser with different
    // HMR hashes after a restart: every page reloaded in a loop ("HMR hash mismatch", 60-100 reloads in 20 s) and
    // stayed on 「アプリケーションを初期化中...」. Reproduced on the always-on dev server and in a worktree; deleting .next
    // fixed it every time. Compiling from scratch on start is slower but reliable.
    turbopackFileSystemCacheForDev: false,
  },
  serverExternalPackages: ['@prisma/client'],
  // There is no page before sign-in (User 2026-11-22): the root answers with an HTTP redirect to the dashboard, before
  // any rendering, so it works without JavaScript; the proxy (proxy.ts) then sends a visitor without a session to /login.
  // app/page.tsx redirects too, in case this rule is bypassed. Not permanent: browsers must not cache it.
  async redirects() {
    return [{ source: '/', destination: '/dashboard', permanent: false }];
  },
};

export default nextConfig;
