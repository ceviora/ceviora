import {
  chmodSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';

const created: string[] = [];

/** Makes every entry removable again (a mode 0 file, a directory with no access), without following links. */
function reopen(path: string) {
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
      chmodSync(path, 0o700);
      for (const name of readdirSync(path)) reopen(join(path, name));
    } else if (stat.isFile()) chmodSync(path, 0o600);
  } catch {
    /* already gone */
  }
}

/** A temp directory that is removed when the test file ends (also with a mode 0 file or a FIFO in it). */
export function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  created.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of created.splice(0)) {
    reopen(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});
