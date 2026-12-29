// @vitest-environment node
/**
 * Two cases that tests/unit/prisma/seed-credentials-failures.test.ts cannot pin well:
 *  - a FIFO at the credentials path is refused. The open is synchronous, so if O_NONBLOCK were dropped the call would
 *    block the worker and the vitest timeout would not fire. The case runs in a child process with its own timeout,
 *    which turns a hang into a failure.
 *  - a line with nothing after `=` is not a value: it is counted as ignored and never returned.
 */
import { spawnSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  parseSeedCredentialText,
  readSeedCredentialFile,
} from '../../../prisma/seed-credentials';

const ROOT = resolve(__dirname, '../../..');
const MODULE = join(ROOT, 'prisma', 'seed-credentials.ts');

describe('seed credentials file: FIFO in a child process', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'seed-cred-fifo-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('refuses a FIFO and exits instead of waiting for a writer', () => {
    const fifo = join(dir, '.env.seed.local');
    const made = spawnSync('mkfifo', [fifo]);
    expect(made.status).toBe(0);

    const script = join(dir, 'run.cjs');
    writeFileSync(
      script,
      [
        `const { readSeedCredentialFile } = require(${JSON.stringify(MODULE)});`,
        'try {',
        `  readSeedCredentialFile(${JSON.stringify(fifo)});`,
        "  console.log('NO_ERROR');",
        '} catch (e) {',
        "  console.log('ERROR:' + (e && e.message));",
        '}',
      ].join('\n')
    );

    const result = spawnSync(process.execPath, ['--import', 'tsx', script], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 15000,
      env: { ...process.env, NODE_ENV: 'test' },
    });

    // A timeout (the child hung on the FIFO) shows up as a signal and an error code, never as a normal exit.
    expect(result.error, 'the child must not hang on a FIFO').toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('ERROR:');
    expect(result.stdout).toContain('is not a regular file');
    expect(result.stdout).not.toContain('NO_ERROR');
  }, 30000);
});

describe('a line with nothing after the = sign', () => {
  it('is counted as ignored and yields no value', () => {
    expect(parseSeedCredentialText('SEED_ADMIN_PASSWORD=\n')).toEqual({
      values: {},
      ignored: 1,
    });
  });

  it('does not hide the other lines of the file', () => {
    const { values, ignored } = parseSeedCredentialText(
      'SEED_ADMIN_PASSWORD=\nSEED_USER_PASSWORD=plain-u\n'
    );
    expect(values).toEqual({ SEED_USER_PASSWORD: 'plain-u' });
    expect(ignored).toBe(1);
  });

  it('reports the dropped line through the note callback when the file is read', () => {
    const dir = mkdtempSync(join(tmpdir(), 'seed-cred-blank-'));
    try {
      const file = join(dir, '.env.seed.local');
      writeFileSync(file, 'SEED_ADMIN_PASSWORD=\n', { mode: 0o600 });
      const notes: string[] = [];
      expect(readSeedCredentialFile(file, m => notes.push(m))).toEqual({});
      expect(notes.join('\n')).toContain('1 line(s)');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
