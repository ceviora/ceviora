// @vitest-environment node
/**
 * Failure and hardening paths of prisma/seed-credentials.ts: no temporary file is left behind, an open error other than
 * ENOENT is thrown, a file that cannot be read counts as empty, a symlink (also one swapped in just before the open) and
 * a FIFO are refused, and a failed tightening does not stop the read. The fs functions are wrapped so that a test can
 * make one fail or run code just before it.
 */
import { execFileSync } from 'child_process';
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  chmodSync,
  unlinkSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fail = vi.hoisted(() => ({
  writeSync: false,
  renameSync: false,
  openCode: undefined as string | undefined,
  readFileSync: false,
  fchmodCode: undefined as string | undefined,
  beforeOpen: undefined as (() => void) | undefined,
  renamedFrom: undefined as string | undefined,
}));

vi.mock('fs', async importOriginal => {
  const actual = await importOriginal<typeof import('fs')>();
  const wrapped = {
    ...actual,
    writeSync: ((...args: Parameters<typeof actual.writeSync>) => {
      if (fail.writeSync) throw new Error('write failed');
      return actual.writeSync(...args);
    }) as typeof actual.writeSync,
    renameSync: ((...args: Parameters<typeof actual.renameSync>) => {
      fail.renamedFrom = String(args[0]);
      if (fail.renameSync) throw new Error('rename failed');
      return actual.renameSync(...args);
    }) as typeof actual.renameSync,
    openSync: ((...args: Parameters<typeof actual.openSync>) => {
      if (fail.beforeOpen) fail.beforeOpen();
      if (fail.openCode) {
        throw Object.assign(new Error('open failed'), { code: fail.openCode });
      }
      return actual.openSync(...args);
    }) as typeof actual.openSync,
    readFileSync: ((...args: Parameters<typeof actual.readFileSync>) => {
      if (fail.readFileSync) throw new Error('read failed');
      return actual.readFileSync(...args);
    }) as typeof actual.readFileSync,
    fchmodSync: ((...args: Parameters<typeof actual.fchmodSync>) => {
      if (fail.fchmodCode) {
        throw Object.assign(new Error('fchmod failed'), {
          code: fail.fchmodCode,
        });
      }
      return actual.fchmodSync(...args);
    }) as typeof actual.fchmodSync,
  };
  return { ...wrapped, default: wrapped };
});

import {
  parseSeedCredentialText,
  readSeedCredentialFile,
  resolveSeedPasswords,
} from '../../../prisma/seed-credentials';

describe('seed-credentials failure and hardening paths', () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'seed-cred-fail-'));
    file = join(dir, '.env.seed.local');
    fail.writeSync = false;
    fail.renameSync = false;
    fail.openCode = undefined;
    fail.readFileSync = false;
    fail.fchmodCode = undefined;
    fail.beforeOpen = undefined;
    fail.renamedFrom = undefined;
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it('leaves no temporary file when the write fails', () => {
    fail.writeSync = true;
    expect(() => resolveSeedPasswords({}, file, vi.fn())).toThrow(
      'write failed'
    );
    expect(readdirSync(dir)).toEqual([]);
  });

  it('leaves no temporary file, and keeps the old file, when the rename fails', () => {
    writeFileSync(file, 'SEED_ADMIN_PASSWORD=earlier-admin\n');
    fail.renameSync = true;
    expect(() => resolveSeedPasswords({}, file, vi.fn())).toThrow(
      'rename failed'
    );
    expect(readdirSync(dir)).toEqual(['.env.seed.local']);
  });

  it('names the temporary file so that the .env.* ignore rules cover it', () => {
    resolveSeedPasswords({}, file, vi.fn());
    expect(fail.renamedFrom).toBeDefined();
    const name = fail.renamedFrom!.split('/').pop()!;
    expect(name.startsWith('.env.')).toBe(true);
    expect(name.endsWith('.tmp')).toBe(true);
  });

  it('throws an open error other than ENOENT', () => {
    writeFileSync(file, 'SEED_ADMIN_PASSWORD=earlier-admin\n');
    fail.openCode = 'EACCES';
    expect(() => readSeedCredentialFile(file)).toThrow('open failed');
    expect(() => resolveSeedPasswords({}, file, vi.fn())).toThrow(
      'open failed'
    );
  });

  it('treats a missing file (ENOENT) as empty', () => {
    expect(readSeedCredentialFile(file)).toEqual({});
  });

  it('treats an unreadable file as empty', () => {
    writeFileSync(file, 'SEED_ADMIN_PASSWORD=earlier-admin\n');
    fail.readFileSync = true;
    expect(readSeedCredentialFile(file)).toEqual({});
  });

  it('drops a quoted line when no callback is given', () => {
    writeFileSync(
      file,
      'SEED_ADMIN_PASSWORD="quoted value"\nSEED_USER_PASSWORD=plain-user\n'
    );
    expect(readSeedCredentialFile(file)).toEqual({
      SEED_USER_PASSWORD: 'plain-user',
    });
  });

  it('prints only the path (never a value) through the default log', () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const result = resolveSeedPasswords({}, file);
    expect(spy).toHaveBeenCalledTimes(1);
    const printed = String(spy.mock.calls[0]![0]);
    expect(printed).toContain(file);
    expect(printed).not.toContain(result.admin);
    expect(printed).not.toContain(result.user);
  });

  describe('a symlink swapped in just before the open', () => {
    it('is refused, and its target is neither read nor changed', () => {
      const target = join(dir, 'target');
      writeFileSync(target, 'SEED_ADMIN_PASSWORD=from-the-target\n');
      chmodSync(target, 0o644);
      writeFileSync(file, 'SEED_ADMIN_PASSWORD=earlier-admin\n');
      fail.beforeOpen = () => {
        unlinkSync(file);
        symlinkSync(target, file);
        fail.beforeOpen = undefined;
      };
      expect(() => resolveSeedPasswords({}, file, vi.fn())).toThrow(
        /regular file/
      );
      expect(statSync(target).mode & 0o777).toBe(0o644);
      expect(readFileSync(target, 'utf8')).toBe(
        'SEED_ADMIN_PASSWORD=from-the-target\n'
      );
      // nothing was written through the link, and nothing of the target was copied into a new file
      expect(readdirSync(dir).sort()).toEqual(['.env.seed.local', 'target']);
    });
  });

  it('refuses a FIFO without waiting for a writer', () => {
    execFileSync('mkfifo', [file]);
    expect(() => readSeedCredentialFile(file)).toThrow(/regular file/);
  });

  it('keeps using the existing values when tightening the mode fails', () => {
    writeFileSync(
      file,
      'SEED_ADMIN_PASSWORD=earlier-admin\nSEED_USER_PASSWORD=earlier-user\n'
    );
    chmodSync(file, 0o644);
    fail.fchmodCode = 'EPERM';
    const log = vi.fn();
    const result = resolveSeedPasswords({}, file, log);
    expect(result).toEqual({ admin: 'earlier-admin', user: 'earlier-user' });
    const logged = log.mock.calls.map(c => String(c[0])).join('\n');
    expect(logged).toContain('EPERM');
    expect(logged).not.toContain('earlier-admin');
    expect(logged).not.toContain('earlier-user');
  });
});

describe('parseSeedCredentialText (no file system)', () => {
  it('returns the accepted values and counts the dropped lines', () => {
    const { values, ignored } = parseSeedCredentialText(
      [
        'SEED_ADMIN_PASSWORD=abc123',
        'SEED_USER_PASSWORD="quoted"',
        "OTHER_KEY='single'",
        'with spaces=ignored-key-shape',
        '# comment',
        '',
      ].join('\r\n')
    );
    expect(values).toEqual({ SEED_ADMIN_PASSWORD: 'abc123' });
    expect(ignored).toBe(2);
  });

  it('treats null, arrays and broken JSON as no values', () => {
    for (const text of ['null', '["a"]', '{"a": ']) {
      expect(parseSeedCredentialText(text)).toEqual({
        values: {},
        ignored: 0,
      });
    }
  });
});
