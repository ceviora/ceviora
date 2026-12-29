/**
 * R1 (`resolveVanishedFindings`, ADR-0023 section 5) has a limit on its read only when the caller passes one. Every call
 * of the application has to pass `R1_READ_TIMEOUT_MS`: without it, statistics left by a large delete can make the read
 * take minutes while the project lock is held.
 */
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '..', '..', '..');

const calls = ['app', 'lib']
  .flatMap(dir =>
    readdirSync(join(ROOT, dir), { recursive: true, encoding: 'utf8' })
      .filter(f => /\.tsx?$/.test(f) && !/generated|__tests__/.test(f))
      .map(f => join(dir, f))
  )
  .flatMap(file =>
    [
      ...readFileSync(join(ROOT, file), 'utf8').matchAll(
        /(?<!function )\bresolveVanishedFindings\(([\s\S]*?)\n? *\)(?:;|\n)/g
      ),
    ].map(m => ({ file, args: m[1]! }))
  );

describe('the callers of R1', () => {
  it('are the CI check, the re-match and the retention job', () => {
    expect(calls.map(c => c.file).sort()).toEqual([
      'app/lib/supply-chain/check-service.ts',
      'app/lib/supply-chain/rematch.ts',
      'app/lib/supply-chain/retention.ts',
    ]);
  });

  it.each(calls)('$file passes the limit of the read', ({ args }) => {
    expect(args).toMatch(/,\s*R1_READ_TIMEOUT_MS,?\s*$/);
  });
});
