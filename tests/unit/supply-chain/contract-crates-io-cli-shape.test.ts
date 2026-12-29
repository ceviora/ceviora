// @vitest-environment node
/**
 * The crate name and version shapes of the server contract are the CLI's (cli/lib/lockfile.mjs). The CLI is a separate
 * bundle with no dependencies, so the patterns are read from its source: a change on one side fails here. The test runs
 * as soon as the CLI handles Cargo.lock: its entry point or its lockfile reader names `cargo-lock` (or `Cargo.lock`), or
 * the reader defines CRATE_NAME. Then the patterns must be found and equal.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CRATE_NAME_PATTERN,
  CRATE_VERSION_PATTERN,
} from '@/app/lib/supply-chain/contract';

const read = (file: string) => readFileSync(join(process.cwd(), file), 'utf8');
const lockfile = read('cli/lib/lockfile.mjs');
const entry = read('cli/ceviora-check.mjs');
const pattern = (name: string) =>
  new RegExp(`const ${name} =\\s*(/.+/);`).exec(lockfile)?.[1];
const handlesCargo =
  /cargo[.-]lock/i.test(entry + lockfile) ||
  lockfile.includes('const CRATE_NAME');

describe('the crate shapes of the CLI and the server', () => {
  it.skipIf(!handlesCargo)('are the same patterns', () => {
    expect(pattern('CRATE_NAME')).toBeDefined();
    expect(pattern('CRATE_VERSION')).toBeDefined();
    expect(pattern('CRATE_NAME')).toBe(CRATE_NAME_PATTERN.toString());
    expect(pattern('CRATE_VERSION')).toBe(CRATE_VERSION_PATTERN.toString());
  });
});
