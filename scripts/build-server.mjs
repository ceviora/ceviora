// カスタムサーバー（server.ts）とワーカー（worker.ts）を本番用にバンドルする。
//
// tsc は `@/...` の別名を書き換えないため、出力を `node dist/server.js` で起動できなかった。
// esbuild で別名を解決し、アプリのコードを
// 1 ファイルずつにまとめる。node_modules のパッケージは外部のままにして、実行時に読み込む
// （ESM 専用のパッケージは Node 22.12 以上の require(esm) で読める）。
//
// 本番イメージは `--prod` の node_modules で動くので、外部に残したパッケージがすべて dependencies にあることを
// ビルドのたびに確かめる（devDependency を import すると、gate は緑のままイメージだけ起動しなくなるため）。
import { build } from 'esbuild';
import { readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';

const result = await build({
  entryPoints: {
    server: 'server.ts',
    worker: 'worker.ts',
    'worker-healthcheck': 'worker-healthcheck.ts',
    // the lockfile parse of the GitHub App sync runs in a worker thread, which needs a script of its own
    // (app/lib/github-app/lockfile.ts)
    'lockfile-parse-thread': 'app/lib/github-app/lockfile-thread.mjs',
    // the workflow check of the GitHub App sync, likewise (app/lib/github-app/workflow-scan.ts)
    'workflow-scan-thread': 'app/lib/github-app/workflow-scan-thread.mjs',
    // the bcrypt threads of the login and the password change (app/lib/auth/password-thread-pool.ts)
    'password-hash-thread': 'app/lib/auth/password-hash-thread.mjs',
  },
  outdir: 'dist',
  bundle: true,
  platform: 'node',
  target: 'node22.12',
  format: 'cjs',
  packages: 'external',
  tsconfig: 'tsconfig.json',
  sourcemap: true,
  // スタックトレースの位置だけを残し、ソース全文はイメージに入れない
  sourcesContent: false,
  metafile: true,
  // 実行時にスタックトレースを元のソースの位置で出す
  banner: { js: "require('node:process').setSourceMapsEnabled?.(true);" },
  logLevel: 'warning',
});

const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const runtimeDeps = new Set(Object.keys(pkg.dependencies ?? {}));
const builtins = new Set(builtinModules);
const missing = new Set();
// outputs (not inputs): inputs also list type-only imports that esbuild drops from the bundle
for (const output of Object.values(result.metafile.outputs)) {
  for (const imp of output.imports ?? []) {
    if (!imp.external || imp.path.startsWith('.') || imp.path.startsWith('/'))
      continue;
    const name = imp.path.startsWith('@')
      ? imp.path.split('/').slice(0, 2).join('/')
      : imp.path.split('/')[0];
    if (name.startsWith('node:') || builtins.has(name)) continue;
    if (!runtimeDeps.has(name)) missing.add(name);
  }
}
// Modules that need the Next.js request context. Imported by the custom server before Next.js has started they throw
// "AsyncLocalStorage accessed in runtime where it is not available" at startup (e.g. via request-auth.ts).
// next/server too: its entry loads the request-scoped async storage (an import of NextResponse in shared code did it).
const NEEDS_NEXT_RUNTIME = ['next/headers', 'next/cache', 'next/server'];
const nextRuntime = new Set();
for (const output of Object.values(result.metafile.outputs)) {
  for (const imp of output.imports ?? []) {
    if (
      NEEDS_NEXT_RUNTIME.some(
        m => imp.path === m || imp.path.startsWith(`${m}/`)
      )
    )
      nextRuntime.add(imp.path);
  }
}
if (nextRuntime.size > 0) {
  console.error(
    `build-server: the server bundle imports ${[...nextRuntime].join(', ')}, which only works inside a Next.js request. ` +
      'Move the code the server needs into a module without Next.js imports (see app/api/_lib/auth/roles.ts).'
  );
  process.exit(1);
}
if (missing.size > 0) {
  console.error(
    `build-server: packages imported at runtime but not in dependencies: ${[...missing].join(', ')}`
  );
  process.exit(1);
}
