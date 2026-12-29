/**
 * Passwords for the accounts the seed scripts create. Nothing is fixed in the source:
 *  - SEED_ADMIN_PASSWORD / SEED_USER_PASSWORD are used when set (and not blank);
 *  - otherwise a random value is generated and kept in `.env.seed.local` at the repository root (dotenv format,
 *    mode 600, ignored by git and docker), never printed. The console line carries only the file path.
 * Values that came from the environment are never written to the file. Call after assertNotProduction().
 */
import { randomBytes } from 'crypto';
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'fs';
import { join } from 'path';

export interface SeedPasswords {
  admin: string;
  user: string;
}

const KEYS = {
  admin: 'SEED_ADMIN_PASSWORD',
  user: 'SEED_USER_PASSWORD',
} as const;

// prisma/ is one level below the repository root; anchored on this file, not on the working directory.
export const SEED_CREDENTIALS_FILE = join(__dirname, '..', '.env.seed.local');

function fromEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name];
  return value !== undefined && value.trim() !== '' ? value : undefined;
}

// Accepted when read back and rewritten verbatim: no whitespace, quotes, '#' or backslash.
const SAFE_VALUE = /^[^\s"'#\\]+$/;

export interface ParsedSeedCredentials {
  values: Record<string, string>;
  /** Lines that look like KEY=value but whose value is not accepted (quotes, spaces). Never the values. */
  ignored: number;
}

/** Pure: parses dotenv text. Touches no file. */
export function parseSeedCredentialText(text: string): ParsedSeedCredentials {
  const values: Record<string, string> = {};
  let ignored = 0;
  for (const line of text.split(/\r?\n/)) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (!match) continue;
    if (SAFE_VALUE.test(match[2])) values[match[1]] = match[2];
    else ignored += 1;
  }
  return { values, ignored };
}

const NOT_REGULAR =
  'is not a regular file (symbolic links and special files are refused); remove it and run the seed again';

// O_NOFOLLOW: a symlink (also one put there between a check and the open) fails with ELOOP. O_NONBLOCK: opening a
// FIFO does not wait for a writer.
const OPEN_FLAGS =
  constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

/** Opens the file for reading. null when it does not exist; throws for a symlink, a special file or any other error. */
function openRegular(file: string): number | null {
  let fd: number;
  try {
    fd = openSync(file, OPEN_FLAGS);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    if (code === 'ELOOP') throw new Error(`${file} ${NOT_REGULAR}`);
    throw error;
  }
  if (!fstatSync(fd).isFile()) {
    closeSync(fd);
    throw new Error(`${file} ${NOT_REGULAR}`);
  }
  return fd;
}

/** Tightens a file that group or others can reach to mode 600. A failure is reported (no value), not fatal. */
function tighten(fd: number, file: string, note: (message: string) => void) {
  try {
    if ((fstatSync(fd).mode & 0o077) !== 0) fchmodSync(fd, 0o600);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'error';
    note(
      `Could not tighten the mode of ${file} (${code}); reading it as it is`
    );
  }
}

/** Opens, checks, tightens and reads the file. null when it does not exist; '' when it cannot be read. */
function readTightened(
  file: string,
  note: (message: string) => void
): string | null {
  const fd = openRegular(file);
  if (fd === null) return null;
  try {
    tighten(fd, file, note);
    return readFileSync(fd, 'utf8');
  } catch {
    return '';
  } finally {
    closeSync(fd);
  }
}

/**
 * Reads the dotenv-format file. Missing -> {}. A symlink or a special file is refused, and so is any open error other
 * than ENOENT (for example EACCES). A file that cannot be read, or garbage -> {}. An existing regular file that group
 * or others can reach is tightened to mode 600. `note` receives messages without values (the count of dropped lines,
 * a failed tightening).
 */
export function readSeedCredentialFile(
  file: string,
  note: (message: string) => void = () => {}
): Record<string, string> {
  const text = readTightened(file, note);
  if (text === null) return {};
  const { values, ignored } = parseSeedCredentialText(text);
  if (ignored > 0) {
    note(
      `${ignored} line(s) in ${file} were ignored (values with quotes or spaces)`
    );
  }
  return values;
}

// The temporary name starts with ".env." so that the ignore rules for .env.* (git, docker) cover it as well.
function writeAtomically(file: string, content: string): void {
  const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  const fd = openSync(tmp, 'wx', 0o600);
  let closed = false;
  try {
    writeSync(fd, content);
    closeSync(fd);
    closed = true;
    renameSync(tmp, file);
  } catch (error) {
    if (!closed) {
      try {
        closeSync(fd);
      } catch {
        /* already closed */
      }
    }
    try {
      unlinkSync(tmp);
    } catch {
      /* nothing left to remove */
    }
    throw error;
  }
}

export function resolveSeedPasswords(
  env: NodeJS.ProcessEnv = process.env,
  file: string = SEED_CREDENTIALS_FILE,
  log: (message: string) => void = message => console.log(message)
): SeedPasswords {
  const admin = fromEnv(env, KEYS.admin);
  const user = fromEnv(env, KEYS.user);
  if (admin !== undefined && user !== undefined) return { admin, user };

  const saved = readSeedCredentialFile(file, log);
  const toWrite: Record<string, string> = { ...saved };
  let generated = 0;
  let reused = 0;

  const pick = (fromEnvValue: string | undefined, key: string): string => {
    if (fromEnvValue !== undefined) return fromEnvValue;
    const previous = saved[key];
    if (previous !== undefined) {
      reused += 1;
      return previous;
    }
    generated += 1;
    const value = randomBytes(18).toString('base64url');
    toWrite[key] = value;
    return value;
  };

  const resolved: SeedPasswords = {
    admin: pick(admin, KEYS.admin),
    user: pick(user, KEYS.user),
  };

  if (generated > 0) {
    const body = Object.entries(toWrite)
      .map(([key, value]) => `${key}=${value}`)
      .join('\n');
    writeAtomically(file, body + '\n');
    log(
      `Seed login secrets: ${generated} generated, ${reused} reused; saved to ${file} (mode 600)`
    );
  }
  return resolved;
}
