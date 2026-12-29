// Bundles the workflow audit CLI (cli/bin/ceviora-workflows.mjs) and its only library, `yaml` (ISC), into one file:
// cli/dist/ceviora-workflows.mjs. The result has no runtime dependency and no install script.
//
// The bundle is a build output and is not committed (cli/dist is ignored with the other dist directories): it is
// reproducible from the pinned `yaml` and esbuild versions in package.json and pnpm-lock.yaml. The license of `yaml`
// is written next to it (cli/dist/LICENSE.yaml) and named in the first lines of the bundle.
//
//   pnpm build:cli [--outdir <dir>]
import { build } from 'esbuild';
import { copyFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export async function buildCli({ outdir = join(root, 'cli', 'dist') } = {}) {
  const require = createRequire(join(root, 'package.json'));
  const yamlPackage = require('yaml/package.json');
  const yamlLicense = join(
    dirname(require.resolve('yaml/package.json')),
    'LICENSE'
  );

  mkdirSync(outdir, { recursive: true });
  const files = {};
  // Both commands that parse YAML are bundled with the same pinned `yaml`
  for (const name of ['ceviora-workflows', 'ceviora-replay']) {
    files[name] = join(outdir, `${name}.mjs`);
    await build({
      entryPoints: [join(root, 'cli', 'bin', `${name}.mjs`)],
      outfile: join(outdir, `${name}.mjs`),
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node22.12',
      minify: false,
      legalComments: 'none',
      banner: {
        js: [
          `// ${name}. Bundles yaml ${yamlPackage.version} (${yamlPackage.license}, Copyright Eemeli Aro): see LICENSE.yaml next to this file.`,
          // yaml's Node build is CommonJS; this lets the bundled require() of Node built-ins work in an ES module
          "import { createRequire as __cevioraCreateRequire } from 'node:module';",
          'const require = __cevioraCreateRequire(import.meta.url);',
        ].join('\n'),
      },
      logLevel: 'warning',
    });
  }
  copyFileSync(yamlLicense, join(outdir, 'LICENSE.yaml'));
  return files; // { 'ceviora-workflows': path, 'ceviora-replay': path }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const i = process.argv.indexOf('--outdir');
  const files = await buildCli(
    i > 0 ? { outdir: resolve(process.argv[i + 1]) } : {}
  );
  for (const file of Object.values(files)) console.log(`built ${file}`);
}
