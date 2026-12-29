// @vitest-environment node
// A limit on the time of a computation is measured in CPU time (process.threadCpuUsage()): on a busy machine the wall
// clock runs on while the thread waits for its turn, and the test fails with nothing wrong in the code. What waits
// between the two readings (an await, a child process, Atomics.wait) needs the wall clock and is left alone: its time is
// not in the CPU time of this thread, so the limit would always hold.
// Found are the usual forms: a const that takes the time and, further down, the difference to it in an expect, in a const
// or returned. A wait that is hidden in a helper is not seen: name such a file in LEFT.
import { readdirSync, readFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { expect, it } from 'vitest';

/** The files that keep the wall clock, with the number of places. */
const LEFT: Record<string, number> = {
  // Far below its limit (under 1 ms of 500), in a file that is not formatted: a change would rewrite the whole file
  'tests/vendors/sanitize-match.test.ts': 1,
  // Two times are compared with each other, not with a limit
  'tests/unit/news/robots.test.ts': 1,
  // A helper waits for a child process
  'tests/unit/scripts/migrate-lock-timeout.docker.test.ts': 2,
};

const WAITS =
  /\bawait\b|\b(?:spawn|exec|execFile)Sync\b|\bAtomics\s*\.\s*wait\b/;

/** The lines on which a computation that waits for nothing starts to be timed by the wall clock. */
function wallClockLimits(text: string): number[] {
  const lines: number[] = [];
  for (const start of text.matchAll(
    /const (\w+) = (performance|Date)\.now\(\);/g
  )) {
    const [whole, name, clock] = start;
    const rest = text.slice(start.index + whole.length);
    const end = new RegExp(
      `(?:expect\\(|const \\w+ =|return\\b[^;]*?)\\s*${clock}\\.now\\(\\) - ${name}\\b`
    ).exec(rest);
    if (!end) continue;
    const between = rest.slice(0, end.index).replace(/\/\/.*$/gm, '');
    // (a second start of the same name: that one is the pair of this end)
    if (between.includes(`const ${name} = `) || WAITS.test(between)) continue;
    lines.push(text.slice(0, start.index).split('\n').length);
  }
  return lines;
}

const timed = (
  body: string,
  end = 'expect(NOW - t0).toBeLessThan(50);',
  clock = 'Date'
) =>
  `it('x', async () => {\n  const t0 = NOW;\n  ${body}\n  ${end}\n});\n`.replaceAll(
    'NOW',
    `${clock}.now()`
  );

it.each([
  ['in an expect', timed('parse();')],
  ['by the other clock', timed('parse();', undefined, 'performance')],
  [
    'in an expect on more lines',
    timed(
      'parse();',
      'expect(\n    NOW - t0,\n    "slow"\n  ).toBeLessThan(5);'
    ),
  ],
  ['in a const', timed('parse();', 'const took = NOW - t0;')],
  ['returned', timed('parse();', 'return [value, NOW - t0];')],
  ['after a comment on waiting', timed('// no await here\n  parse();')],
])('finds a computation that is timed by the wall clock: %s', (_, text) => {
  expect(wallClockLimits(text)).toEqual([2]);
});

it.each([
  'await stop();',
  "spawnSync('node', ['x.mjs']);",
  "execFileSync('node', ['x.mjs']);",
  'Atomics.wait(cell, 0, 0, 100);',
])('leaves what waits: %s', body => {
  expect(wallClockLimits(timed(body))).toEqual([]);
  // and the next one of the same name is still found
  expect(wallClockLimits(timed(body) + timed('parse();'))).toEqual([7]);
});

it('no test times a computation by the wall clock: use process.threadCpuUsage() (cpuMsSince in the other tests), unless it waits', () => {
  const files = readdirSync('tests', { recursive: true, encoding: 'utf8' })
    .filter(file => /\.test\.tsx?$/.test(file))
    .map(file => join('tests', file).split(sep).join('/'));
  expect(files.length).toBeGreaterThan(300);
  const found = files
    .map(file => ({ file, lines: wallClockLimits(readFileSync(file, 'utf8')) }))
    .filter(({ file, lines }) => lines.length !== (LEFT[file] ?? 0));
  expect(found).toEqual([]);
});
