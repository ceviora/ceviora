// @vitest-environment node
/**
 * Where "the first line of a key, then dots" stops being an example, and how far below a header its body may stand
 * (#593, CRO-6). The keys are made for each run, so nothing here is a credential.
 */
import { createCipheriv, generateKeyPairSync, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { placeholderReason } from '../../../cli/lib/secret-rules.mjs';
import { scanLines } from '../../../cli/lib/secret-scan.mjs';

const uint32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};
const field = (value: Buffer | string) => {
  const b = Buffer.from(value as string);
  return Buffer.concat([uint32(b.length), b]);
};
// the openssh-key-v1 format (PROTOCOL.key of OpenSSH), without a passphrase
const PREAMBLE = Buffer.concat([
  Buffer.from('openssh-key-v1\0'),
  field('none'),
  field('none'),
  field(''),
  uint32(1),
]);
const FIXED = PREAMBLE.toString('base64').length;
const HEADER = ['-----BEGIN', 'OPENSSH', 'PRIVATE KEY-----'].join(' ');
const END = ['-----END', 'OPENSSH', 'PRIVATE KEY-----'].join(' ');

/** The base64 of an ed25519 key as ssh-keygen writes it, without an example word behind its fixed beginning. */
function opensshBody(): string {
  for (;;) {
    const jwk = generateKeyPairSync('ed25519').privateKey.export({
      format: 'jwk',
    }) as Record<string, string>;
    const x = Buffer.from(jwk.x!, 'base64url');
    const d = Buffer.from(jwk.d!, 'base64url');
    const pub = Buffer.concat([field('ssh-ed25519'), field(x)]);
    const check = randomBytes(4);
    const secret = Buffer.concat([
      check,
      check,
      pub,
      field(Buffer.concat([d, x])),
      field('test'),
    ]);
    const padding = Buffer.from(
      Array.from({ length: (8 - (secret.length % 8)) % 8 }, (_, i) => i + 1)
    );
    const body = Buffer.concat([
      PREAMBLE,
      field(pub),
      field(Buffer.concat([secret, padding])),
    ]).toString('base64');
    if (!placeholderReason(body.slice(FIXED))) return body;
  }
}

const scan = (lines: string[]) =>
  scanLines(lines, { path: 'deploy/key' }).map(f => ({
    ruleId: f.ruleId,
    line: f.line,
    unverified: f.unverified,
  }));
const FOUND = [{ ruleId: 'private-key', line: 1, unverified: false }];

describe('the first line of a key, then dots', () => {
  it('a whole key on one line is a key, also with dots behind it', () => {
    const body = opensshBody();
    expect(body.length).toBeGreaterThan(70);
    expect(scan([HEADER, `${body}...`, END])).toEqual(FOUND);
    expect(scan([`${HEADER}\\n${body}...\\n${END}`])).toEqual(FOUND);
    // more than the first line, cut off: still not the line that documents copy
    const cut = `${body.slice(0, 200)}...`;
    expect(scan([HEADER, cut, END]).map(f => f.ruleId)).toEqual([
      'private-key',
    ]);
  });

  it('is an example inside JSON that is a string in JSON', () => {
    const first = opensshBody().slice(0, 70);
    const inner = JSON.stringify({ private_key: `${HEADER}\n${first}...\n` });
    expect(scan([JSON.stringify({ credentials: inner })])).toEqual([]);
  });

  it('is an example when the dots are a string of their own on the next line', () => {
    const first = opensshBody().slice(0, 70);
    expect(scan([`const key = "${HEADER}\\n${first}" +`, '  "...";'])).toEqual(
      []
    );
    expect(scan([`"${HEADER}\\n" +`, `"${first}" +`, '"..."'])).toEqual([]);
  });
});

describe('the body of a key with a passphrase, below its headers', () => {
  it('is found behind Proc-Type, DEK-Info and a blank line', () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    for (;;) {
      const cipher = createCipheriv(
        'aes-128-cbc',
        randomBytes(16),
        randomBytes(16)
      );
      const body = Buffer.concat([
        cipher.update(privateKey.export({ type: 'pkcs1', format: 'der' })),
        cipher.final(),
      ]).toString('base64');
      if (placeholderReason(body.slice(0, 70))) continue;
      const iv = randomBytes(16).toString('hex').toUpperCase();
      const name = ['RSA', 'PRIVATE KEY-----'].join(' ');
      expect(
        scan([
          `-----BEGIN ${name}`,
          'Proc-Type: 4,ENCRYPTED',
          `DEK-Info: AES-128-CBC,${iv}`,
          '',
          ...body.match(/.{1,64}/g)!,
          `-----END ${name}`,
        ])
      ).toEqual(FOUND);
      // also with other text behind the header on its line, where only a body that is near belongs to it
      expect(
        scan([
          `-----BEGIN ${name} # the key of the deploy`,
          'Proc-Type: 4,ENCRYPTED',
          `DEK-Info: AES-128-CBC,${iv}`,
          '',
          ...body.match(/.{1,64}/g)!,
          `-----END ${name}`,
        ])
      ).toEqual(FOUND);
      return;
    }
  });
});
