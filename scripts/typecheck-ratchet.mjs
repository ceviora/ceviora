#!/usr/bin/env node
// Type-check the whole application and fail when the number of errors changes the wrong way.
//
// tsconfig.json only covers app/layout.tsx and app/page.tsx (plus "Emergency" excludes), so `pnpm typecheck` misses
// almost everything. tsconfig.full.json covers app / lib / contexts / hooks / server.ts /
// worker.ts / proxy.ts. The codebase still has errors there, so instead of requiring zero this script ratchets the
// error count per file and per TS code against .typecheck-baseline.json.
// Line numbers are not compared, so edits that only move code do not count as new errors. Errors without a location (missing type definitions, ...) are counted under "<global>".
//
//   node scripts/typecheck-ratchet.mjs
//       RC 1 when any count grew, and also when any count went down without lowering the baseline in the same change
//       (otherwise the fixed errors would stay as room for new ones).
//   node scripts/typecheck-ratchet.mjs --update
//       write the current counts as the baseline. Refused when any count grew.
//   node scripts/typecheck-ratchet.mjs --update --allow-growth
//       write the baseline even though counts grew (renames, a deliberate trade-off). Prints the growth: paste it into
//       the PR description.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const BASELINE = '.typecheck-baseline.json';
const update = process.argv.includes('--update');
const allowGrowth = process.argv.includes('--allow-growth');

const tsc = spawnSync(
  'pnpm',
  ['exec', 'tsc', '-p', 'tsconfig.full.json', '--pretty', 'false'],
  {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  }
);
if (tsc.error) {
  console.error(`typecheck-ratchet: could not run tsc: ${tsc.error.message}`);
  process.exit(2);
}
const lines = `${tsc.stdout ?? ''}${tsc.stderr ?? ''}`.split('\n');

/** { "<file>": { "TS2339": 3, ... } } */
const current = {};
/** first line of each diagnostic, keyed by "<file> <code>", to print the offending ones */
const diagnostics = new Map();
let total = 0;
for (const line of lines) {
  const located = line.match(/^(.+?)\(\d+,\d+\): error (TS\d+):/);
  const global = located ? null : line.match(/^error (TS\d+):/);
  if (!located && !global) continue;
  const file = located ? located[1] : '<global>';
  const code = located ? located[2] : global[1];
  current[file] ??= {};
  current[file][code] = (current[file][code] ?? 0) + 1;
  const key = `${file} ${code}`;
  if (!diagnostics.has(key)) diagnostics.set(key, []);
  diagnostics.get(key).push(line);
  total++;
}
if (total === 0 && tsc.status !== 0) {
  // tsc failed without reporting diagnostics (bad config, crash): never treat that as "0 errors"
  console.error(lines.join('\n').slice(0, 2000));
  console.error(
    'typecheck-ratchet: tsc exited with an error but printed no diagnostics'
  );
  process.exit(2);
}

const baseline = existsSync(BASELINE)
  ? JSON.parse(readFileSync(BASELINE, 'utf8'))
  : null;
const allowedOf = (file, code) => baseline?.files?.[file]?.[code] ?? 0;

const grown = [];
for (const [file, codes] of Object.entries(current)) {
  for (const [code, count] of Object.entries(codes)) {
    const allowed = allowedOf(file, code);
    if (count > allowed) grown.push({ file, code, allowed, count });
  }
}
let fixed = 0;
for (const [file, codes] of Object.entries(baseline?.files ?? {})) {
  for (const [code, allowed] of Object.entries(codes))
    fixed += Math.max(0, allowed - (current[file]?.[code] ?? 0));
}

const summary = items =>
  items
    .map(g => `  ${g.file}: ${g.code} ${g.allowed} -> ${g.count}`)
    .join('\n');
const sorted = obj =>
  Object.fromEntries(
    Object.keys(obj)
      .sort()
      .map(k => [k, typeof obj[k] === 'object' ? sorted(obj[k]) : obj[k]])
  );

if (update) {
  if (grown.length > 0 && baseline && !allowGrowth) {
    console.error(
      `typecheck-ratchet: refusing to update: these counts grew (use --allow-growth to accept them):`
    );
    console.error(summary(grown));
    process.exit(1);
  }
  writeFileSync(
    BASELINE,
    `${JSON.stringify({ total, files: sorted(current) }, null, 2)}\n`
  );
  console.log(
    `typecheck-ratchet: baseline updated: ${baseline?.total ?? 'none'} -> ${total} errors in ${Object.keys(current).length} files`
  );
  if (grown.length > 0 && baseline)
    console.log(
      `accepted growth (put this in the PR description):\n${summary(grown)}`
    );
  process.exit(0);
}

if (!baseline) {
  console.error(
    `typecheck-ratchet: ${BASELINE} is missing (create it with --update)`
  );
  process.exit(2);
}

if (grown.length > 0) {
  console.error('typecheck-ratchet: new type errors:');
  for (const g of grown) {
    const shown = diagnostics.get(`${g.file} ${g.code}`) ?? [];
    console.error(shown.slice(0, 10).join('\n'));
  }
  console.error(
    `typecheck-ratchet: ${total} errors (baseline ${baseline.total}); counts that grew (file: code baseline -> now):`
  );
  console.error(summary(grown));
  process.exit(1);
}
if (fixed > 0) {
  console.error(
    `typecheck-ratchet: ${fixed} errors were fixed (${baseline.total} -> ${total}): lower the baseline in this change ` +
      'with `node scripts/typecheck-ratchet.mjs --update` so they do not become room for new errors'
  );
  process.exit(1);
}
console.log(`typecheck-ratchet: ${total} errors (baseline ${baseline.total})`);
process.exit(0);
