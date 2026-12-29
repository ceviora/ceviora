#!/usr/bin/env node
// 使われていないファイル・export・依存（knip）を、baseline（scripts/deadcode-baseline.json）より増やさない。
// 新しい件があれば RC=1。baseline にあって消えた件も RC=1（`--write` で baseline を縮める）。`--write` は新しい件が
// あると拒否する（`--allow-growth` を付けたときだけ書き、増えた件を出す。PR 本文に貼る）。
// Fail on a knip issue that is not in the baseline, and on a baseline entry that is gone (shrink it with --write).
// knip runs at the repository root whatever the cwd, so the file names match the baseline (CRO-4).
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from './lib/deadcode-policy.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const baselinePath = join(here, 'deadcode-baseline.json');
const raw = execFileSync(
  'pnpm',
  ['exec', 'knip', '--reporter', 'json', '--no-exit-code', '--no-progress'],
  {
    cwd: join(here, '..'),
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'inherit'],
  }
);
const result = run({
  report: JSON.parse(raw),
  baseline: JSON.parse(readFileSync(baselinePath, 'utf8')).issues,
  argv: process.argv.slice(2),
});
for (const line of result.err) console.error(line);
for (const line of result.out) console.log(line);
if (result.write)
  writeFileSync(baselinePath, `${JSON.stringify(result.write, null, 2)}\n`);
process.exit(result.code);
