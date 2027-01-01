// @vitest-environment node
/**
 * Private keys in the formats that ssh-keygen and OpenSSL write. The keys are made for each run, so nothing here is a
 * credential. A random body is not enough: an OpenSSH key without a passphrase always has a long run of "A" in its first
 * line, and the check for example values took it for filler (0.2.2 and earlier).
 */
import { generateKeyPairSync, randomBytes, type KeyObject } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { placeholderReason } from '../../../cli/lib/secret-rules.mjs';
import { scanLines } from '../../../cli/lib/secret-scan.mjs';

const block = (kind: string, body: string[]) => [
  ['-----BEGIN', kind, 'PRIVATE KEY-----'].filter(Boolean).join(' '),
  ...body,
  ['-----END', kind, 'PRIVATE KEY-----'].filter(Boolean).join(' '),
];
const wrap = (text: string, width: number) =>
  text.match(new RegExp(`.{1,${width}}`, 'g'))!;

// the openssh-key-v1 format (PROTOCOL.key of OpenSSH), without a passphrase
const uint32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};
const field = (value: Buffer | string) => {
  const b = Buffer.from(value as string);
  return Buffer.concat([uint32(b.length), b]);
};
const mpint = (value: Buffer) =>
  field(value[0]! & 0x80 ? Buffer.concat([Buffer.alloc(1), value]) : value);
const PREAMBLE = Buffer.concat([
  Buffer.from('openssh-key-v1\0'),
  field('none'),
  field('none'),
  field(''),
  uint32(1),
]);
const PREAMBLE_CHARS = PREAMBLE.toString('base64').length;

function openssh(key: KeyObject): string {
  const jwk = key.export({ format: 'jwk' }) as Record<string, string>;
  const part = (name: string) => Buffer.from(jwk[name]!, 'base64url');
  let pub: Buffer;
  let priv: Buffer;
  if (jwk.kty === 'OKP') {
    pub = Buffer.concat([field('ssh-ed25519'), field(part('x'))]);
    priv = Buffer.concat([pub, field(Buffer.concat([part('d'), part('x')]))]);
  } else if (jwk.kty === 'EC') {
    const point = Buffer.concat([Buffer.from([4]), part('x'), part('y')]);
    pub = Buffer.concat([
      field('ecdsa-sha2-nistp256'),
      field('nistp256'),
      field(point),
    ]);
    priv = Buffer.concat([pub, mpint(part('d'))]);
  } else {
    const type = field('ssh-rsa');
    pub = Buffer.concat([type, mpint(part('e')), mpint(part('n'))]);
    priv = Buffer.concat([
      type,
      ...['n', 'e', 'd', 'qi', 'p', 'q'].map(name => mpint(part(name))),
    ]);
  }
  const check = randomBytes(4);
  const secret = Buffer.concat([check, check, priv, field('test')]);
  const padding = Buffer.from(
    Array.from({ length: (8 - (secret.length % 8)) % 8 }, (_, i) => i + 1)
  );
  return Buffer.concat([
    PREAMBLE,
    field(pub),
    field(Buffer.concat([secret, padding])),
  ]).toString('base64');
}

const make = {
  ed25519: () => generateKeyPairSync('ed25519').privateKey,
  ecdsa: () => generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey,
  rsa: () => generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey,
};
/**
 * The first 70 characters of a random body can hold "fake" or "todo". A whole key is found all the same (its length
 * agrees with what it declares); a key whose body a test breaks is then dropped as an example: draw again. The body,
 * not its first line: a line can be shorter than what is looked at.
 */
function drawn(draw: () => string[], skip = 0): string[] {
  for (;;) {
    const lines = draw();
    const body = lines.slice(1, -1).join('');
    if (!placeholderReason(body.slice(skip, 70))) return lines;
  }
}
const opensshLines = (kind: keyof typeof make, width = 70) =>
  drawn(
    () => block('OPENSSH', wrap(openssh(make[kind]()), width)),
    PREAMBLE_CHARS
  );
const pem = (kind: keyof typeof make, type: 'pkcs1' | 'pkcs8' | 'sec1') =>
  drawn(() =>
    (make[kind]().export({ type, format: 'pem' } as never) as unknown as string)
      .trim()
      .split('\n')
  );

const scan = (lines: string[]) =>
  scanLines(lines, { path: 'deploy/key' }).map(f => ({
    ruleId: f.ruleId,
    line: f.line,
    unverified: f.unverified,
  }));
const FOUND = [{ ruleId: 'private-key', line: 1, unverified: false }];

describe('private keys as the tools write them', () => {
  it.each(['ed25519', 'ecdsa', 'rsa'] as const)(
    'OpenSSH format without a passphrase: %s',
    kind => {
      const lines = opensshLines(kind);
      // the reason for this file: the run is in every such key
      expect(lines[1]).toMatch(/A{8}/);
      expect(scan(lines)).toEqual(FOUND);
    }
  );

  it.each([
    ['rsa', 'pkcs1'],
    ['rsa', 'pkcs8'],
    ['ecdsa', 'sec1'],
    ['ecdsa', 'pkcs8'],
    ['ed25519', 'pkcs8'],
  ] as const)('PEM format: %s %s', (kind, type) => {
    expect(scan(pem(kind, type))).toEqual(FOUND);
  });

  it('an OpenSSH key wrapped at any width, also inside its fixed beginning', () => {
    for (let width = 32; width <= 100; width++) {
      const lines = opensshLines('ed25519', width);
      expect(scan(lines), `${width}`).toEqual(FOUND);
      expect(scan([lines.join('\\n')]), `${width}, one line`).toEqual(FOUND);
    }
  });

  it.each(['aes256-ctr', 'aes256-gcm@openssh.com'])(
    'OpenSSH format with a passphrase: %s',
    cipher => {
      // not random, so that the fixture is the same on every run (the salt is within the first 70 characters)
      const bytes = Buffer.from(
        Array.from({ length: 16 }, (_, i) => i * 37 + 11)
      );
      const salt = field(Buffer.concat([field(bytes), uint32(16)]));
      const key = Buffer.concat([
        Buffer.from('openssh-key-v1\0'),
        ...[cipher, 'bcrypt', salt].map(field),
        uint32(1),
        ...[randomBytes(51), randomBytes(144)].map(field),
      ]).toString('base64');
      expect(scan(block('OPENSSH', wrap(key, 70)))).toEqual(FOUND);
    }
  );

  it('an OpenSSH key on one line of source code or JSON', () => {
    const text = opensshLines('ed25519').join('\\n');
    expect(scan([`const key = "${text}\\n";`])).toEqual(FOUND);
    expect(scan([`{"key": "${text}\\n"}`])).toEqual(FOUND);
  });

  it.each([
    ['OpenSSH', () => opensshLines('ed25519')],
    ['PKCS8', () => pem('rsa', 'pkcs8')],
    ['PKCS1', () => pem('rsa', 'pkcs1')],
  ])('%s inside JSON that is a string in JSON', (_name, draw) => {
    let text = `${draw().join('\n')}\n`;
    for (let depth = 1; depth <= 3; depth++) {
      text = JSON.stringify({ private_key: text });
      expect(scan([text]), `depth ${depth}`).toEqual(FOUND);
    }
  });

  it('a key behind other text that says PRIVATE KEY on the same line', () => {
    const text = pem('rsa', 'pkcs8').join('\\n');
    const header = block('', [])[0]!;
    expect(scan([`PRIVATE KEY: "${text}"`])).toEqual(FOUND);
    expect(scan([`{"SSH PRIVATE KEY": "${text}"}`])).toEqual(FOUND);
    expect(scan([`{"example": "${header}...", "deploy": "${text}"}`])).toEqual(
      FOUND
    );
    // also behind the first window of a long line
    expect(
      scan([
        `{"PRIVATE KEY": "", "pad": "${' '.repeat(30000)}", "k": "${text}"}`,
      ])
    ).toEqual(FOUND);
  });

  it('a body without line breaks that holds an example word by chance', () => {
    const lines = pem('rsa', 'pkcs8');
    const body = lines.slice(1, -1).join('');
    for (const word of ['fake', 'todo', 'xxxx']) {
      const text = `${body.slice(0, 700)}${word}${body.slice(700)}`;
      expect(scan([lines[0]!, text, lines.at(-1)!]), word).toEqual(FOUND);
    }
  });
});

describe('examples of a private key stay out', () => {
  const start = PREAMBLE.toString('base64');
  it.each([
    ['filler only', 'A'.repeat(64)],
    ['the fixed beginning, then dots', `${start}...`],
    ['the fixed beginning, then an ellipsis', `${start}\u2026`],
    ['a part of the beginning, then dots', `${start.slice(0, 40)}...`],
    ['the fixed beginning, then filler', `${start}${'x'.repeat(18)}`],
    ['the fixed beginning, then a run', `${start}${'A'.repeat(18)}`],
    ['the fixed beginning, then a word', `${start}EXAMPLEexampleEXAM`],
  ])('%s', (_name, body) => {
    expect(scan(block('OPENSSH', [body]))).toEqual([]);
  });

  // the whole first line is what people copy into a document; it says the type of the key and nothing of the key
  it.each(['ed25519', 'ecdsa', 'rsa'] as const)(
    'the first line of an %s key, then dots',
    kind => {
      const [header, first, second, ...more] = opensshLines(kind);
      const end = more.at(-1)!;
      for (const dots of ['...', '\u2026']) {
        expect(scan([header!, `${first}${dots}`, end])).toEqual([]);
        expect(scan([header!, first!, dots, end])).toEqual([]);
        expect(scan([`"${header}\\n${first}\\n${dots}\\n${end}"`])).toEqual([]);
      }
      // dots further on do not make the key an example
      expect(scan([header!, first!, second!, '...', end])).toEqual(FOUND);
      expect(scan([`${header}\\n${first}\\n${second}...`])).toEqual(FOUND);
    }
  );

  it('dots in JSON that is a string in JSON', () => {
    const text = JSON.stringify({
      private_key: `${block('', ['...']).join('\n')}`,
    });
    expect(scan([JSON.stringify({ credentials: text })])).toEqual([]);
  });
});
