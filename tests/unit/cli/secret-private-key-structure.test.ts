// @vitest-environment node
/**
 * Private keys that the comparison with example values, the unchanged header line or an unknown format hid until 0.2.3.
 * The keys are made for each run, so nothing here is a credential.
 */
import { execFileSync } from 'node:child_process';
import {
  createCipheriv,
  generateKeyPairSync,
  randomBytes,
  type KeyObject,
} from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { scanHistory, scanLines } from '../../../cli/lib/secret-scan.mjs';

const PRIVATE = ['PRIVATE', 'KEY'].join(' ');
const block = (kind: string, body: string[]) => [
  `-----BEGIN ${kind}${PRIVATE}-----`,
  ...body,
  `-----END ${kind}${PRIVATE}-----`,
];
const wrap = (text: string, width = 64) =>
  text.match(new RegExp(`.{1,${width}}`, 'g'))!;
const lines = (key: KeyObject, type = 'pkcs8') =>
  (key.export({ type, format: 'pem' } as never) as unknown as string)
    .trim()
    .split('\n');
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
const uint32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};
const field = (value: Buffer | string) => {
  const b = Buffer.from(value as string);
  return Buffer.concat([uint32(b.length), b]);
};

const scan = (text: string[], path = 'deploy/key') =>
  scanLines(text, { path }).map(f => [f.ruleId, f.line, f.unverified]);
const FOUND = [['private-key', 1, false]];

/** DER: SEQUENCE { INTEGER 0, OCTET STRING <body> }, with `spelled` as the base64 at character 24. */
function derWith(spelled: string): string {
  const body = Buffer.from(
    Array.from({ length: 300 }, (_, i) => (i * 73 + 41) & 255)
  );
  Buffer.from(
    spelled.padEnd(Math.ceil(spelled.length / 4) * 4, 'Q'),
    'base64'
  ).copy(body, 10);
  const inner = Buffer.concat([
    Buffer.from([2, 1, 0, 4, 0x82, body.length >> 8, body.length & 255]),
    body,
  ]);
  return Buffer.concat([
    Buffer.from([0x30, 0x82, inner.length >> 8, inner.length & 255]),
    inner,
  ]).toString('base64');
}

describe('a key whose first line looks like an example', () => {
  it.each([
    'fake',
    'todo',
    'xxxx',
    'Dummy',
    'example',
    '////////////',
    'A'.repeat(20),
  ])('is found when its lengths agree: %s', word => {
    const body = derWith(word);
    expect(body.slice(0, 64)).toContain(word);
    expect(scan(block('', wrap(body)))).toEqual(FOUND);
    expect(scan([block('', wrap(body)).join('\\n')])).toEqual(FOUND);
    // cut short, it is what a document shows
    expect(scan(block('', [wrap(body)[0]!]))).toEqual([]);
  });

  it.each(['secp384r1', 'secp521r1', 'secp256k1'])(
    'explicit curve parameters: %s',
    namedCurve => {
      const key = generateKeyPairSync('ec', {
        namedCurve,
        paramEncoding: 'explicit',
      }).privateKey;
      expect(scan(lines(key))).toEqual(FOUND);
      expect(scan(lines(key, 'sec1'))).toEqual(FOUND);
    }
  );

  it('a Diffie-Hellman key', () => {
    const { privateKey } = generateKeyPairSync('dh', { group: 'modp14' });
    expect(scan(lines(privateKey))).toEqual(FOUND);
  });
});

const encryptedPem = (word = '') => {
  const cipher = createCipheriv(
    'aes-128-cbc',
    randomBytes(16),
    randomBytes(16)
  );
  const der = rsa.export({ type: 'pkcs1', format: 'der' });
  let body = Buffer.concat([cipher.update(der), cipher.final()]).toString(
    'base64'
  );
  body = body.slice(0, 20) + word + body.slice(20 + word.length);
  const iv = randomBytes(16).toString('hex').toUpperCase();
  return block('RSA ', [
    'Proc-Type: 4,ENCRYPTED',
    `DEK-Info: AES-128-CBC,${iv}`,
    '',
    ...wrap(body),
  ]);
};
const packet = (tag: number, body: Buffer) =>
  Buffer.concat([Buffer.from([0xc0 | tag, 255]), uint32(body.length), body]);
const pgp = () =>
  block('PGP ', [
    'Version: GnuPG v2',
    'Comment: made for "a test"',
    'Comment: two',
    'Comment: three',
    '',
    ...wrap(
      Buffer.concat([
        packet(5, randomBytes(200)),
        packet(13, Buffer.from('u')),
        packet(2, randomBytes(100)),
      ]).toString('base64')
    ),
    '=aB3d',
  ]).map(line => line.replace(`${PRIVATE}-----`, `${PRIVATE} BLOCK-----`));
const sshCom = () => {
  const rest = randomBytes(300);
  const body = Buffer.concat([
    Buffer.from('3f6ff9eb', 'hex'),
    uint32(rest.length + 8),
    rest,
  ]).toString('base64');
  return [
    `---- BEGIN SSH2 ENCRYPTED ${PRIVATE} ----`,
    'Subject: me',
    'Comment: "a comment that goes on \\',
    'in the next line"',
    ...wrap(body, 70),
    `---- END SSH2 ENCRYPTED ${PRIVATE} ----`,
  ];
};
const putty = (version = 3, encryption = 'none') => [
  `PuTTY-User-Key-File-${version}: ssh-ed25519`,
  `Encryption: ${encryption}`,
  'Comment: me@example',
  'Public-Lines: 2',
  ...wrap(
    Buffer.concat([field('ssh-ed25519'), field(randomBytes(32))]).toString(
      'base64'
    )
  ),
  'Private-Lines: 1',
  field(randomBytes(32)).toString('base64'),
  `Private-MAC: ${randomBytes(32).toString('hex')}`,
];

const FORMATS: [string, () => string[]][] = [
  ['PEM with a passphrase', () => encryptedPem()],
  ['PEM with a passphrase that spells "fake"', () => encryptedPem('fake')],
  ['OpenPGP with comments', pgp],
  ['SSH.com', sshCom],
  ['PuTTY 2', () => putty(2)],
  ['PuTTY 3', () => putty(3, 'aes256-cbc')],
  ['PKCS#8', () => lines(rsa)],
];
describe.each(FORMATS)('%s', (_name, make) => {
  it('on lines of its own, indented, and commented out', () => {
    const key = make();
    expect(scan(key)).toEqual(FOUND);
    expect(scan(key.map(line => `    ${line}`))).toEqual(FOUND);
    expect(scan(key.map(line => `# ${line}`.trim()))).toEqual(FOUND);
  });

  it('on one line of JSON, also as other languages escape it', () => {
    const json = JSON.stringify({ k: make().join('\n') });
    expect(scan([json])).toEqual(FOUND);
    expect(scan([JSON.stringify({ a: json })])).toEqual(FOUND);
    expect(scan([json.replaceAll('/', '\\/')])).toEqual(FOUND);
    expect(scan([json.replaceAll('+', '\\u002B')])).toEqual(FOUND);
  });

  it('as base64 of the whole file, on one line and wrapped', () => {
    if (!make()[0]!.startsWith('-----BEGIN')) return;
    const text = Buffer.from(`${make().join('\n')}\n`).toString('base64');
    expect(scan([`  tls.key: ${text}`])).toEqual(FOUND);
    expect(scan(wrap(text, 76))).toEqual(FOUND);
  });

  it('in source code, one string for each line', () => {
    const key = make().filter(
      line => !line.includes('"') && !line.endsWith('\\')
    );
    expect(scan(key.map(line => `  '${line}\\n' +`))).toEqual(FOUND);
  });
});

it('OpenPGP packets with the old headers, as gpg writes them', () => {
  const old = (tag: number, body: Buffer) =>
    Buffer.concat([
      Buffer.from([0x80 | (tag << 2) | 1, body.length >> 8, body.length & 255]),
      body,
    ]);
  const secret = randomBytes(300);
  Buffer.from('fakefake', 'base64').copy(secret, 9);
  const body = Buffer.concat([old(5, secret), old(13, Buffer.from('u'))]);
  const key = block('PGP ', ['', ...wrap(body.toString('base64'))]);
  expect(key[2]).toContain('fakefake');
  expect(scan(key)).toEqual(FOUND);
});

describe('other text on the line of a key', () => {
  const token = ['AKIA', 'QZ7PLM4XW9RT2KVB'].join('');
  it('a secret behind a .ppk file is found as well', () => {
    const line = JSON.stringify({
      ppk: `${putty().join('\r\n')}\r\n`,
      id: token,
    });
    expect(scan([line]).map(f => f[0])).toEqual([
      'private-key',
      'aws-access-key-id',
    ]);
  });

  it.each([["['H', 'E']"], ['"H", "E",'], ['"H"+"E"'], ['"H\\nE"']])(
    'headers without a key are names in source code: %s',
    shape => {
      const [header, end] = block('', []);
      const text = shape
        .replaceAll('H', '\0')
        .replaceAll('E', '\u0001')
        .replaceAll('\0', header!)
        .replaceAll('\u0001', end!);
      expect(scan([`x = ${text};`])).toEqual([]);
      expect(scan([`x = ${text}; id = '${token}'`]).map(f => f[0])).toEqual([
        'aws-access-key-id',
      ]);
    }
  );

  it('two header names do not hide a secret behind them', () => {
    const [header] = block('', []);
    const line = `x = ['${header}', '${header}x'], '${token}'`;
    expect(scan([line]).map(f => f[0])).toEqual(['aws-access-key-id']);
  });

  it('a header name in front of a key', () => {
    const [header] = block('', []);
    expect(scan([`["${header}", "${lines(rsa).join('\\n')}"]`])).toEqual(FOUND);
  });
});

describe('a header without its key does not hide another secret of the line', () => {
  const [header] = block('', []);
  const token = ['sk_li', 've_aB3dE5gH7jK9mN2pQ4rS6tU8'].join('');
  const rules = (text: string[]) => scan(text).map(f => `${f[1]} ${f[0]}`);
  it.each([
    ['an attribute behind it', [`f({ begin: '<H>', token: '<T>' }, '\\n');`]],
    ['a message', ['printf("<H> token: <T>\\n")']],
    [
      'a comment that looks like a body below',
      ["const b = '<H>', t = '<T>';", `// ${randomBytes(32).toString('hex')}`],
    ],
  ])('%s', (_name, text) => {
    const lines = text.map(line =>
      line.replace('<H>', header!).replace('<T>', token)
    );
    expect(rules(lines)).toContain('1 stripe-live-key');
  });

  it('a key in a comment behind the name of a header', () => {
    const [first, ...rest] = lines(rsa);
    expect(
      rules([
        `# "${header}" "${token}" ${first}`,
        ...rest.map(line => `# ${line}`),
      ])
    ).toEqual(['1 stripe-live-key', '1 private-key']);
  });

  it('an example in front of a key', () => {
    const example = `${header}MIIExxxx${'aB3d'.repeat(15)}`;
    expect(scan([`${example} "${lines(rsa).join('\\n')}"`])).toContainEqual(
      FOUND[0]
    );
  });
});

describe('a key right behind an escape', () => {
  const pemText = `${lines(rsa).join('\n')}\n`;
  const encoded = Buffer.from(pemText).toString('base64');
  // System.Text.Json of .NET
  const net = (value: unknown) =>
    JSON.stringify(value)
      .replaceAll('\\"', '\\u0022')
      .replaceAll('+', '\\u002B');
  it.each([
    ['\\n', `"x\\n${encoded}"`],
    ['\\u0022', net({ c: JSON.stringify({ key: encoded }) })],
    ['\\u003d', `KEY\\u003d${encoded}`],
    ['%0A', `a%0A${encoded}`],
    ['a line that a patch adds', `+${encoded}`],
    [
      'a byte order mark',
      `K=${Buffer.from(`\ufeff${pemText}`).toString('base64')}`,
    ],
  ])('base64: %s', (_name, line) => {
    expect(scan([line])).toEqual(FOUND);
  });

  it('line breaks as XML and .NET write them', () => {
    for (const lineBreak of ['&#10;', '&#xA;', '\\u000a', '\\r\\n']) {
      expect(scan([lines(rsa).join(lineBreak)]), lineBreak).toEqual(FOUND);
      expect(scan([wrap(encoded, 76).join(lineBreak)]), lineBreak).toEqual(
        FOUND
      );
    }
  });

  it('JWK and WireGuard', () => {
    const jwk = generateKeyPairSync('ec', {
      namedCurve: 'P-256',
    }).privateKey.export({ format: 'jwk' });
    expect(scan([net({ c: JSON.stringify(jwk) })])).toEqual([
      ['private-jwk', 1, false],
    ]);
    const key = randomBytes(32).toString('base64');
    expect(scan([net({ c: JSON.stringify({ presharedKey: key }) })])).toEqual([
      ['wireguard-key', 1, false],
    ]);
    expect(scan([`x\\u000aPRE_SHARED_KEY=${key}`])).toEqual([
      ['wireguard-key', 1, false],
    ]);
    // 43 characters whose last one cannot end 32 bytes
    expect(scan([`PresharedKey = ${key.slice(0, 42)}B=`])).toEqual([]);
  });

  it('the type of a JWK 20 lines away, and one that is too far', () => {
    const { d } = generateKeyPairSync('ec', {
      namedCurve: 'P-256',
    }).privateKey.export({ format: 'jwk' });
    const between = (n: number) => [
      '{ "kty": "EC",',
      ...Array(n).fill('"x5c": "",'),
      `"d": "${d}" }`,
    ];
    expect(scan(between(20))).toEqual([['private-jwk', 22, false]]);
    expect(scan(between(60))).toEqual([]);
  });
});

it('base64 of a file that begins with something else', () => {
  const encode = (text: string) => Buffer.from(text).toString('base64');
  const key = `${lines(rsa).join('\n')}\n`;
  const certificate = `-----BEGIN CERTIFICATE-----\n${wrap(randomBytes(600).toString('base64')).join('\n')}\n-----END CERTIFICATE-----\n`;
  for (const text of [
    `\n${key}`,
    certificate + key,
    `Bag Attributes\n    localKeyID: 01\nKey Attributes: <No Attributes>\n${key}`,
    putty().join('\r\n'),
    sshCom().join('\n'),
  ]) {
    const wrapped = wrap(encode(text), 76);
    expect(scan([encode(text)]), text.slice(0, 20)).toEqual(FOUND);
    expect(scan(wrapped), text.slice(0, 20)).toEqual(FOUND);
    expect(scan([JSON.stringify({ k: wrapped.join('\n') })])).toEqual(FOUND);
    expect(scan(wrapped.map(line => `  "${line}" +`))).toEqual(FOUND);
  }
});

it('a key whose end is out of sight, with a short example word by chance, is reported as unverified', () => {
  const [header, first] = block('', wrap(derWith('fake')));
  expect(scan([header!, first!])).toEqual([['private-key', 1, true]]);
  expect(scan([header!, wrap(derWith('example'))[0]!])).toEqual([]);
});

describe('private keys that are not a block', () => {
  const jwk = (key: KeyObject) => key.export({ format: 'jwk' }) as object;
  const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const ed = generateKeyPairSync('ed25519');
  it.each([
    ['RSA', rsa],
    ['EC', ec.privateKey],
    ['OKP', ed.privateKey],
  ])('JWK: %s', (_name, key) => {
    const found = [['private-jwk', expect.any(Number), false]];
    const text = JSON.stringify(jwk(key));
    expect(scan([text])).toEqual(found);
    expect(scan([JSON.stringify({ keys: text })])).toEqual(found);
    expect(
      scan(JSON.stringify({ keys: [jwk(key)] }, null, 2).split('\n'))
    ).toEqual(found);
  });

  it('JWK in JavaScript and YAML', () => {
    const { kty, crv, d } = jwk(ec.privateKey) as Record<string, string>;
    expect(
      scan([`const key = { kty: '${kty}', crv: '${crv}', d: '${d}' };`])
    ).toEqual([['private-jwk', 1, false]]);
    expect(scan([`kty: ${kty}`, `crv: ${crv}`, `d: ${d}`])).toEqual([
      ['private-jwk', 3, false],
    ]);
    expect(scan([JSON.stringify({ kty: 'oct', d })])).toEqual([]);
  });

  it('a public JWK, or a "d" of something else, is not one', () => {
    expect(scan([JSON.stringify(jwk(ec.publicKey))])).toEqual([]);
    expect(
      scan([JSON.stringify({ d: randomBytes(32).toString('base64url') })])
    ).toEqual([]);
    expect(scan([JSON.stringify({ kty: 'EC', d: 'x'.repeat(43) })])).toEqual(
      []
    );
  });

  it('age: the checksum decides between found and unverified', () => {
    // the example key of the specification (C2SP age.md)
    const key = ['AGE-SECRET', `KEY-1${'GFPYYSJZ'.repeat(6)}GFPQ4EGAEX`].join(
      '-'
    );
    expect(scan([key])).toEqual([['age-secret-key', 1, false]]);
    expect(scan([`${key.slice(0, -1)}Q`])).toEqual([
      ['age-secret-key', 1, true],
    ]);
    expect(scan(['AGE-SECRET-KEY-1...'])).toEqual([]);
    // the post-quantum form, with a checksum that is not right for it
    expect(scan([key.replace('KEY-1', 'KEY-PQ-1')])).toEqual([
      ['age-secret-key', 1, true],
    ]);
    // as age-keygen writes it, inside a string
    const file = `# created: 2026-12-31\n${key}\n`;
    expect(scan([JSON.stringify({ k: file })])).toEqual([
      ['age-secret-key', 1, false],
    ]);
    expect(
      scan([JSON.stringify({ k: JSON.stringify({ k: file }) })])
    ).toHaveLength(1);
  });

  it('WireGuard', () => {
    const key = randomBytes(32);
    key[0]! &= 248;
    key[31] = (key[31]! & 127) | 64;
    const text = key.toString('base64');
    expect(scan(['[Interface]', `PrivateKey = ${text}`])).toEqual([
      ['wireguard-key', 2, false],
    ]);
    expect(
      scan([`PresharedKey=${randomBytes(32).toString('base64')}`])
    ).toEqual([['wireguard-key', 1, false]]);
    const found = [['wireguard-key', 1, false]];
    const conf = JSON.stringify({
      c: `[Interface]\r\nPrivateKey = ${text}\r\n`,
    });
    for (const line of [
      conf,
      JSON.stringify({ c: conf }),
      conf
        .replaceAll('/', '\\/')
        .replaceAll('+', '\\u002B')
        .replaceAll('=', '\\u003d'),
      `privateKey: ${text}`,
      `WG_PRIVATE_KEY=${text}`,
      JSON.stringify({ PrivateKey: text }),
    ])
      expect(scan([line]), line.replaceAll(text, '')).toEqual(found);
    // each of the fixed bits
    const other = Buffer.from(key);
    other[31]! |= 128;
    expect(scan([`PrivateKey = ${other.toString('base64')}`])).toEqual([
      ['wireguard-key', 1, true],
    ]);
    key[0]! |= 1;
    expect(scan([`PrivateKey = ${key.toString('base64')}`])).toEqual([
      ['wireguard-key', 1, true],
    ]);
    expect(scan([`PublicKey = ${text}`])).toEqual([]);
    expect(scan([`PrivateKey = ${'A'.repeat(43)}=`])).toEqual([]);
  });
});

describe('what is not a private key stays out', () => {
  const base64 = (text: string) => Buffer.from(text).toString('base64');
  it.each([
    [
      'a certificate in base64',
      [base64(`-----BEGIN CERTIFICATE-----\n${'MIIB'.repeat(40)}\n`)],
    ],
    [
      'a public key in base64',
      [base64(`-----BEGIN PUBLIC KEY-----\n${'MIIB'.repeat(40)}\n`)],
    ],
    ['an example in base64', [base64(`${block('', ['...']).join('\n')}\n`)]],
    [
      'a parser of .ppk files',
      [
        "if (line.startsWith('PuTTY-User-Key-File-2: ssh-rsa'))",
        'return true;',
      ],
    ],
    [
      'a .ppk example',
      [...putty().slice(0, 6), 'Private-Lines: 1', 'x'.repeat(48)],
    ],
    [
      'a PEM example with a passphrase',
      block('RSA ', [
        'Proc-Type: 4,ENCRYPTED',
        `DEK-Info: AES-128-CBC,${'0'.repeat(32)}`,
        '',
        'fakekeyfakekeyfakekeyfakekeyfakekey',
      ]),
    ],
  ])('%s', (_name, text) => {
    expect(scan(text)).toEqual([]);
  });
});

// what every OpenSSH key without a passphrase begins with, up to the first letters of an ed25519 public key
const PUBLIC_START = Buffer.concat([
  Buffer.from('openssh-key-v1\0'),
  field('none'),
  field('none'),
  field(''),
  uint32(1),
  uint32(51),
  field('ssh-ed25519'),
  uint32(32),
]);
describe('--history reads the lines around a change', () => {
  const dirs: string[] = [];
  afterAll(() =>
    dirs.forEach(dir => rmSync(dir, { recursive: true, force: true }))
  );
  /** Commits each version of the file and returns the findings as [rule, line, number of the commit]. */
  async function history(versions: string[][]) {
    const dir = mkdtempSync(join(tmpdir(), 'ceviora-history-'));
    dirs.push(dir);
    const git = (...args: string[]) =>
      execFileSync(
        'git',
        [
          '-C',
          dir,
          '-c',
          'user.name=t',
          '-c',
          'user.email=t@example.invalid',
          '-c',
          'commit.gpgsign=false',
          ...args,
        ],
        { encoding: 'utf8' }
      ).trim();
    git('init', '-q');
    const commits: string[] = [];
    for (const version of versions) {
      writeFileSync(join(dir, 'key'), `${version.join('\n')}\n`);
      git('add', 'key');
      git('commit', '-q', '-m', 'x');
      commits.push(git('rev-parse', 'HEAD'));
    }
    const found: unknown[] = [];
    await scanHistory(
      dir,
      {},
      (findings: { ruleId: string; line: number }[], commit: string) =>
        findings.forEach(f =>
          found.push([f.ruleId, f.line, commits.indexOf(commit)])
        )
    );
    return found;
  }

  it.each([
    ['PKCS#8', lines(rsa), 1],
    ['with a passphrase', encryptedPem(), 4],
    ['SSH.com', sshCom(), 4],
    ['PuTTY', putty(), 7],
  ] as const)(
    'a body that replaces an example, and is taken out again: %s',
    async (_name, key, head) => {
      const example = [...key.slice(0, head), '...', key.at(-1)!];
      const text = (part: readonly string[]) => ['a', 'b', ...part, 'c'];
      expect(await history([text(example), text(key), text(example)])).toEqual([
        ['private-key', 3, 1],
      ]);
    }
  );

  it('a change next to a key does not report the key again', async () => {
    const key = lines(rsa);
    expect(
      await history([key, [...key, 'after'], ['before', ...key, 'after']])
    ).toEqual([['private-key', 1, 0]]);
  });

  it('a line below a key that is whole in one line does not report the key again', async () => {
    const one = `KEY="${lines(rsa).join('\\n')}"`;
    const encoded = `tls.key: ${Buffer.from(lines(rsa).join('\n')).toString('base64')}`;
    const ppk = JSON.stringify({ k: putty().join('\n') });
    for (const key of [one, encoded, ppk])
      for (const next of ['DEBUG=true', '', 'name: foo', 'abcd'])
        expect(
          await history([
            [key, 'x y'],
            [key, next, 'x y'],
          ]),
          next
        ).toEqual([['private-key', 1, 0]]);
  });

  it('a NUL far from the start of the file does not hide what a commit adds', async () => {
    const file = Array.from(
      { length: 700 },
      (_, i) => `line number ${i} of it`
    );
    file[560] = 'a\0b';
    const token = ['AKIA', 'QZ7PLM4XW9RT2KVB'].join('');
    const added = file.with(555, `id = ${token}`);
    expect(await history([file, added, file])).toEqual([
      ['aws-access-key-id', 556, 1],
    ]);
  });

  it('only a private key counts on a line that did not change', async () => {
    const token = `id = ${['AKIA', 'QZ7PLM4XW9RT2KVB'].join('')}`;
    const header = lines(rsa)[0]!;
    const example = [`${header} ${token}`, '...'];
    expect(
      (
        await history([
          [token, 'a'],
          [token, 'b'],
          example,
          [example[0]!, ...lines(rsa).slice(1)],
        ])
      ).map(([rule, , commit]) => [rule, commit])
    ).toEqual(
      expect.arrayContaining([
        ['aws-access-key-id', 0],
        ['private-key', 3],
      ])
    );
    expect(
      await history([
        [token, 'a'],
        [token, 'b'],
      ])
    ).toEqual([['aws-access-key-id', 1, 0]]);
  });

  it('a comment that ignores the next line, and an AWS key ID, count on a line that did not change', async () => {
    const id = `id = ${['AKIA', 'QZ7PLM4XW9RT2KVB'].join('')}`;
    const secret = `secret = ${'aB3dE5gH7j'.repeat(4)}`;
    const mark = '# ceviora-credentials-ignore-next-line';
    expect(
      await history([
        [mark, 'x'],
        [mark, id],
      ])
    ).toEqual([]);
    expect(
      await history([
        [id, 'x'],
        [id, secret],
      ])
    ).toEqual([
      ['aws-secret-access-key', 2, 1], // the newest commit comes first
      ['aws-access-key-id', 1, 0],
    ]);
  });

  it('base64 in long lines whose first one did not change', async () => {
    const key = (n: number) => {
      const body = Buffer.concat([
        PUBLIC_START,
        Buffer.from(
          Array.from({ length: 200 }, (_, i) => (i * n * 7 + n) & 255)
        ),
      ]);
      const text = block('OPENSSH ', wrap(body.toString('base64'), 70)).join(
        '\n'
      );
      return wrap(Buffer.from(text).toString('base64'), 120);
    };
    const [a, b] = [key(3), key(5)];
    expect(a[0]).toBe(b[0]);
    expect((await history([a, b])).map(f => (f as unknown[])[2])).toEqual([
      1, 0,
    ]);
  });

  it('an array of lines as PHP writes it, below a header that did not change', async () => {
    const array = (part: string[]) =>
      part.map(line => `${JSON.stringify(line).replaceAll('/', '\\/')},`);
    const key = encryptedPem();
    expect(
      await history([
        array([...key.slice(0, 4), '...', key.at(-1)!]),
        array(key),
      ])
    ).toEqual([['private-key', 1, 1]]);
  });

  it('a key at any place of a long file is found once', async () => {
    const key = lines(rsa);
    for (const at of [1955, 1960, 1975, 1998, 2000, 2039, 2040, 4000]) {
      const file = Array.from({ length: 4200 }, (_, i) => `line ${i}`);
      file.splice(at, 0, ...key);
      expect(await history([file]), `${at}`).toEqual([
        ['private-key', at + 1, 0],
      ]);
    }
  });
});

it('many headers do not make the scan slow', () => {
  const header = block('', [])[0]!;
  const encoded = Buffer.from(header).toString('base64');
  const inputs = [
    Array(20_000).fill(header),
    [Array(20_000).fill(`${header}\\n`).join('')],
    Array(20_000).fill('PuTTY-User-Key-File-2: ssh-rsa'),
    [header, ...Array(20_000).fill('Comment: a')],
    Array(20_000)
      .fill(['Encryption: none', 'PuTTY-User-Key-File-2: ssh-rsa'])
      .flat(),
    [Array(20_000).fill(encoded).join(' ')],
    Array(20_000).fill(encoded),
  ];
  // one long run of a character in the middle of a line
  for (const run of ['\\', ' ', 'n', '+', '\t', "'", '\\n'])
    for (const [before, after] of [
      ['a', 'x'],
      ['a', '!'],
      ['', '!'],
    ]) {
      const long = `${before}${run.repeat(100_000 / run.length)}${after}`;
      inputs.push(
        [header, long],
        [`${header}${long}`],
        ['PuTTY-User-Key-File-2: ssh-rsa', long],
        [`${encoded}${long}`]
      );
    }
  const slashes = '\\'.repeat(7_800);
  inputs.push([
    ...Array(10).fill(slashes),
    `"d":"${'aB3'.repeat(15)}",`.repeat(150),
  ]);
  inputs.push(Array(6_000).fill(`aB3d${encoded}${'aB3d'.repeat(6)}`));
  // many headers, or many keys of one kind, that all look at the same long lines
  inputs.push(
    [
      `${header} x `.repeat(15_000),
      ...Array(4).fill(`A:${'\\u00z'.repeat(24_000)}`),
    ],
    [
      `${header} `.repeat(3_500),
      ...Array(4).fill(`a: ${'\\/'.repeat(65_000)}`),
    ],
    [
      ...Array(40).fill('"kty":"RSX",'.repeat(600)),
      ...Array(40).fill(`"d":"${'aB3'.repeat(15)}",`.repeat(150)),
      ...Array(40).fill('"kty":"RSX",'.repeat(600)),
    ],
    Array(130).fill(`"kty":"RS","d":"${'aB3'.repeat(15)}",`.repeat(130))
  );
  for (const [i, input] of inputs.entries()) {
    const before = process.threadCpuUsage();
    scanLines(input, { path: 'x' });
    const { user, system } = process.threadCpuUsage(before);
    expect((user + system) / 1000, `input ${i}`).toBeLessThan(2500);
  }
  // in the history, every header that did not change looks for a new line below it
  for (const line of ['PuTTY-User-Key-File-2: ssh-rsa', encoded]) {
    const before = process.threadCpuUsage();
    scanLines(Array(30_000).fill(line), {
      path: 'x',
      isNew: i => i % 60 === 0,
    });
    const { user, system } = process.threadCpuUsage(before);
    expect((user + system) / 1000, line).toBeLessThan(2500);
  }
}, 60_000);

it('many keys in one line read the line below them once', () => {
  const [header] = block('', []);
  const line = `${header}${'aB3dE5gH'.repeat(4)} `.repeat(14_000);
  for (const below of [' ', '"', '\\n']) {
    const before = process.threadCpuUsage();
    scanLines([line, below.repeat(130_000)], { path: 'x' });
    const { user, system } = process.threadCpuUsage(before);
    expect((user + system) / 1000, JSON.stringify(below)).toBeLessThan(2500);
  }
});
