/**
 * The App's JWT (ADR-0026 section 5). Signing is closed in this module: everything else asks an `AppJwtSigner` for a
 * token and never sees the key. The key is read from the file named by GITHUB_APP_PRIVATE_KEY_FILE by the worker
 * process only, at first use (importing this module reads nothing), and is kept in memory only. A KMS signer replaces
 * `createFileSigner` by implementing the same interface.
 *
 * RS256 with node:crypto: no new dependency. The key and the token never reach a log or an error message.
 */
import { createPrivateKey, createSign, type KeyObject } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';

/** Signs the JWT's `header.payload` (the signing input) and returns the base64url signature. */
export interface AppJwtSigner {
  sign(signingInput: string): Promise<string>;
}

export class AppKeyError extends Error {}

/** GitHub accepts at most 10 minutes; the clock may run ahead of GitHub's, so `iat` is set 60 s back. */
export const APP_JWT_TTL_S = 9 * 60;
export const APP_JWT_BACKDATE_S = 60;

const base64url = (input: Buffer | string) =>
  Buffer.from(input).toString('base64url');

/** A key file that group or others can read is refused (the permission bits 0o077 must be clear). */
export const KEY_FILE_FORBIDDEN_MODE = 0o077;

async function assertKeyFileMode(path: string): Promise<void> {
  const { mode } = await stat(path);
  if (mode & KEY_FILE_FORBIDDEN_MODE)
    throw new AppKeyError(
      'the GitHub App private key file is readable by group or others (use mode 0600)'
    );
}

async function readKeyFile(path: string): Promise<string> {
  await assertKeyFileMode(path);
  return readFile(path, 'utf8');
}

/**
 * What is wrong with the App's configuration, checked when the worker starts (without reading the key): the App id, and
 * the key file's presence and mode. Null when it is usable.
 */
export async function appConfigProblem(
  env: NodeJS.ProcessEnv = process.env
): Promise<string | null> {
  if (!/^[0-9]{1,20}$/.test(env['GITHUB_APP_ID'] ?? ''))
    return 'GITHUB_APP_ID is not set to the numeric App id';
  const path = env['GITHUB_APP_PRIVATE_KEY_FILE'];
  if (!path) return 'GITHUB_APP_PRIVATE_KEY_FILE is not set';
  try {
    await assertKeyFileMode(path);
  } catch (error) {
    return error instanceof AppKeyError
      ? error.message
      : 'GITHUB_APP_PRIVATE_KEY_FILE cannot be read';
  }
  return null;
}

/** The signer behind a private key file, read on first use. */
export function createFileSigner(
  env: NodeJS.ProcessEnv = process.env,
  read: (path: string) => Promise<string> = readKeyFile
): AppJwtSigner {
  let key: Promise<KeyObject> | undefined;
  const load = async (): Promise<KeyObject> => {
    const path = env['GITHUB_APP_PRIVATE_KEY_FILE'];
    if (!path) throw new AppKeyError('GITHUB_APP_PRIVATE_KEY_FILE is not set');
    try {
      return createPrivateKey(await read(path));
    } catch (error) {
      if (error instanceof AppKeyError) throw error;
      // The reason (path, parser text) can name the key: only the fact is reported
      throw new AppKeyError('the GitHub App private key could not be read');
    }
  };
  return {
    async sign(signingInput) {
      // A failed read is not cached, so the next call can recover once the file is fixed
      key ??= load().catch(error => {
        key = undefined;
        throw error;
      });
      const signer = createSign('RSA-SHA256');
      signer.update(signingInput);
      return signer.sign(await key).toString('base64url');
    },
  };
}

/** A signed JWT (`iss` = the App id) valid for APP_JWT_TTL_S. `now` is injected. */
export async function createAppJwt(
  signer: AppJwtSigner,
  appId: string,
  now: Date
): Promise<string> {
  if (!/^[0-9]{1,20}$/.test(appId))
    throw new AppKeyError('GITHUB_APP_ID is not a numeric App id');
  const seconds = Math.floor(now.getTime() / 1000);
  const input = `${base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${base64url(
    JSON.stringify({
      iat: seconds - APP_JWT_BACKDATE_S,
      exp: seconds + APP_JWT_TTL_S,
      iss: appId,
    })
  )}`;
  return `${input}.${await signer.sign(input)}`;
}
