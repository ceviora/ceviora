import { createVerify, generateKeyPairSync } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  APP_JWT_BACKDATE_S,
  APP_JWT_TTL_S,
  AppKeyError,
  appConfigProblem,
  createAppJwt,
  createFileSigner,
} from '@/app/lib/github-app/app-jwt';

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
});
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
const dir = mkdtempSync(join(tmpdir(), 'ghapp-jwt-'));
const keyFile = join(dir, 'app.pem');
writeFileSync(keyFile, pem, { mode: 0o600 });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const NOW = new Date('2026-11-15T12:00:00Z');
const decode = (part: string) =>
  JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

describe('App JWT', () => {
  it('is an RS256 JWT that verifies with the public key, with iss, iat (backdated) and exp (under 10 min)', async () => {
    const signer = createFileSigner({ GITHUB_APP_PRIVATE_KEY_FILE: keyFile });
    const jwt = await createAppJwt(signer, '123456', NOW);
    const [header, payload, signature] = jwt.split('.');
    expect(decode(header)).toEqual({ alg: 'RS256', typ: 'JWT' });
    const seconds = NOW.getTime() / 1000;
    expect(decode(payload)).toEqual({
      iss: '123456',
      iat: seconds - APP_JWT_BACKDATE_S,
      exp: seconds + APP_JWT_TTL_S,
    });
    expect(APP_JWT_TTL_S + APP_JWT_BACKDATE_S).toBeLessThanOrEqual(600);
    const verify = createVerify('RSA-SHA256');
    verify.update(`${header}.${payload}`);
    expect(verify.verify(publicKey, Buffer.from(signature, 'base64url'))).toBe(
      true
    );
  });

  it('reads nothing until the first signature, and reads the file once', async () => {
    const read = vi.fn(async () => pem);
    const signer = createFileSigner(
      { GITHUB_APP_PRIVATE_KEY_FILE: '/x/key.pem' },
      read
    );
    expect(read).not.toHaveBeenCalled();
    await createAppJwt(signer, '1', NOW);
    await createAppJwt(signer, '1', NOW);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith('/x/key.pem');
  });

  it('refuses without a key file setting, and does not leak the path or the parser text', async () => {
    await expect(createFileSigner({}).sign('x')).rejects.toThrow(AppKeyError);
    const secretPath = '/very/secret/path/key.pem';
    const signer = createFileSigner(
      { GITHUB_APP_PRIVATE_KEY_FILE: secretPath },
      async () => {
        throw new Error(`ENOENT ${secretPath}`);
      }
    );
    const error = await signer.sign('x').catch((e: Error) => e);
    expect(error).toBeInstanceOf(AppKeyError);
    expect((error as Error).message).not.toContain('secret');
  });

  it('rejects a file that is not a private key', async () => {
    const signer = createFileSigner(
      { GITHUB_APP_PRIVATE_KEY_FILE: 'k' },
      async () => 'not a key'
    );
    await expect(signer.sign('x')).rejects.toThrow(AppKeyError);
  });

  it('does not cache a failed read: the next call recovers', async () => {
    let good = false;
    const signer = createFileSigner(
      { GITHUB_APP_PRIVATE_KEY_FILE: 'k' },
      async () => {
        if (!good) throw new Error('boom');
        return pem;
      }
    );
    await expect(signer.sign('x')).rejects.toThrow(AppKeyError);
    good = true;
    await expect(signer.sign('x')).resolves.toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it('rejects a non-numeric App id', async () => {
    const signer = createFileSigner({ GITHUB_APP_PRIVATE_KEY_FILE: keyFile });
    await expect(createAppJwt(signer, '12.3', NOW)).rejects.toThrow(
      AppKeyError
    );
    await expect(createAppJwt(signer, '', NOW)).rejects.toThrow(AppKeyError);
  });

  it('refuses a key file that group or others can read, and accepts mode 0600', async () => {
    const loose = join(dir, 'loose.pem');
    writeFileSync(loose, pem, { mode: 0o644 });
    chmodSync(loose, 0o644);
    const error = await createFileSigner({ GITHUB_APP_PRIVATE_KEY_FILE: loose })
      .sign('x')
      .catch((e: Error) => e);
    expect(error).toBeInstanceOf(AppKeyError);
    expect((error as Error).message).toMatch(/readable by group or others/);
    expect((error as Error).message).not.toContain(loose);
    chmodSync(loose, 0o600);
    await expect(
      createFileSigner({ GITHUB_APP_PRIVATE_KEY_FILE: loose }).sign('x')
    ).resolves.toBeTruthy();
  });
});

describe('start-up check of the App configuration', () => {
  it('names what is missing without reading the key', async () => {
    expect(await appConfigProblem({})).toMatch(/GITHUB_APP_ID/);
    expect(await appConfigProblem({ GITHUB_APP_ID: 'abc' })).toMatch(
      /GITHUB_APP_ID/
    );
    expect(await appConfigProblem({ GITHUB_APP_ID: '1' })).toMatch(
      /GITHUB_APP_PRIVATE_KEY_FILE is not set/
    );
    expect(
      await appConfigProblem({
        GITHUB_APP_ID: '1',
        GITHUB_APP_PRIVATE_KEY_FILE: join(dir, 'nope.pem'),
      })
    ).toMatch(/cannot be read/);
  });

  it('refuses a loose mode and accepts a good file', async () => {
    const file = join(dir, 'start.pem');
    writeFileSync(file, 'not read here', { mode: 0o600 });
    chmodSync(file, 0o640);
    expect(
      await appConfigProblem({
        GITHUB_APP_ID: '1',
        GITHUB_APP_PRIVATE_KEY_FILE: file,
      })
    ).toMatch(/group or others/);
    chmodSync(file, 0o600);
    expect(
      await appConfigProblem({
        GITHUB_APP_ID: '12345',
        GITHUB_APP_PRIVATE_KEY_FILE: file,
      })
    ).toBeNull();
  });
});
