#!/usr/bin/env node
// 本番の依存（--prod）のライセンスを、許可リストと確認済みの例外（scripts/license-exceptions.json）で確かめる。
// 新しい違反があれば RC=1。使われなくなった例外も RC=1（例外の表から消す）。
// Check production dependency licenses against the allowlist and reviewed exceptions. New violation or stale exception → RC=1.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluate } from './lib/license-policy.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const exceptions = JSON.parse(
  readFileSync(join(here, 'license-exceptions.json'), 'utf8')
).exceptions;
const raw = execFileSync('pnpm', ['licenses', 'list', '--prod', '--json'], {
  encoding: 'utf8',
  maxBuffer: 64 * 1024 * 1024,
  stdio: ['ignore', 'pipe', 'inherit'],
});
const { violations, stale } = evaluate(JSON.parse(raw), exceptions);
// 使われなくなった例外は失敗にする（表は減る方向にだけ動かす。消えた依存が戻ってきたら再確認させる）
for (const s of stale)
  console.error(
    `unused exception: ${s.name} (${s.license}) — remove it from scripts/license-exceptions.json`
  );
if (violations.length || stale.length) {
  if (violations.length)
    console.error(
      'license check failed: these production dependencies are not on the allowlist and have no reviewed exception'
    );
  for (const v of violations)
    console.error(`  ${v.name}@${v.versions.join(',')}  ${v.license}`);
  console.error(
    'Review the license with legal counsel; add an exception only after that review (see scripts/lib/license-policy.mjs).'
  );
  process.exit(1);
}
console.log(
  `license check passed (${exceptions.length} reviewed exceptions in use)`
);
