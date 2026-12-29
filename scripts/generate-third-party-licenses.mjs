#!/usr/bin/env node
// build の前に dist/third-party-licenses.txt を作る（package.json の prebuild）。git には入れない（dist は .gitignore）。
// 認証なしで配られる public/ には置かない。ログインした利用者だけが /api/licenses で読む（版の公開を避ける）。
// 0 件、またはライセンスのファイルが無い項目が 20% を超えたら RC=1 で build を止める。
// Writes dist/third-party-licenses.txt before `next build`; fails the build on an empty or mostly-missing result.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  appendixCount,
  buildEntries,
  checkEntries,
  render,
} from './lib/third-party-licenses.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const licensesDir = join(here, 'licenses');
const raw = execFileSync('pnpm', ['licenses', 'list', '--prod', '--json'], {
  encoding: 'utf8',
  maxBuffer: 64 * 1024 * 1024,
  stdio: ['ignore', 'pipe', 'inherit'],
});
const entries = buildEntries({ report: JSON.parse(raw), root, licensesDir });
const check = checkEntries(entries);
if (!check.ok) {
  console.error(`third-party licenses: ${check.reason}`);
  process.exit(1);
}
const out = join(root, 'dist', 'third-party-licenses.txt');
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, render(entries, { licensesDir }));
const count = kind => entries.filter(e => e.kind === kind).length;
console.log(
  `third-party licenses: ${entries.length} entries (production ${count('production')}, next compiled ${count('next-compiled')}, bundled dev ${count('bundled-dev')}, fixed ${count('fixed')}; ${check.missing} without a license file; appendix ${appendixCount(entries, licensesDir)}) -> dist/third-party-licenses.txt`
);
