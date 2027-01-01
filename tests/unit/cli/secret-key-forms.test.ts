// @vitest-environment node
/** Private keys in the forms that 0.2.3 did not see. Every key is made here; none is in the repository. */
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { classify, keyIn } from '../../../cli/lib/key-bytes.mjs';
import { findSpans, runCli, scanLines } from '../../../cli/lib/secret-scan.mjs';

type Finding = { ruleId: string; unverified: boolean; line: number };
const scan = (text: string, path = 'config.txt') =>
  (scanLines(text.split('\n'), { path }) as Finding[]).map(
    f => `${f.ruleId}${f.unverified ? '?' : ''}:${f.line}`
  );
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const ed = generateKeyPairSync('ed25519');
const der = (key: typeof rsa.privateKey, type: 'pkcs8' | 'pkcs1' | 'sec1') =>
  key.export({ type: type as 'pkcs8', format: 'der' }) as Buffer;
const encrypted = rsa.privateKey
  .export({
    type: 'pkcs1',
    format: 'pem',
    cipher: 'aes-128-cbc',
    passphrase: 'x',
  })
  .toString()
  .trim();
const base64 = (data: string | Buffer) => Buffer.from(data).toString('base64');
const clamped = () => {
  const key = randomBytes(32);
  key[0]! &= 248;
  key[31] = (key[31]! & 127) | 64;
  return key.toString('base64');
};
const u32 = (...n: number[]) => {
  const b = Buffer.alloc(n.length * 4);
  n.forEach((v, i) => b.writeUInt32BE(v, i * 4));
  return b;
};
/** A Java key store with one entry: 1 is a private key, 2 a certificate, 3 a secret key. */
const store = (magic: number, tag: number) =>
  Buffer.concat([
    u32(magic, 2, 1, tag),
    Buffer.from([0, 1, 0x61]),
    Buffer.alloc(8),
    Buffer.from([0, 1, 0x58]),
    u32(40),
    randomBytes(60),
  ]);

describe('base64 without a header', () => {
  it.each([
    ['RSA, PKCS#8', der(rsa.privateKey, 'pkcs8')],
    ['RSA, PKCS#1', der(rsa.privateKey, 'pkcs1')],
    ['EC, PKCS#8', der(ec.privateKey, 'pkcs8')],
    ['EC, SEC1', der(ec.privateKey, 'sec1')],
    ['Ed25519', der(ed.privateKey, 'pkcs8')],
  ])('%s in a setting, quoted, and on several lines', (_name, key) => {
    const text = base64(key);
    expect(scan(`JWT_PRIVATE_KEY=${text}`)).toEqual(['private-key:1']);
    expect(scan(`key: "${text}"`)).toEqual(['private-key:1']);
    expect(scan(`{"a":1,"key":"${text}"}`)).toEqual(['private-key:1']);
    expect(scan(`key: |\n  ${text.match(/.{1,64}/g)!.join('\n  ')}`)).toEqual([
      'private-key:2',
    ]);
  });
  it('a key store', () => {
    expect(scan(`KEYSTORE=${base64(store(0xfeedfeed, 1))}`)).toEqual([
      'private-key-store:1',
    ]);
  });
  it('public keys, certificates and signatures are none', () => {
    for (const key of [rsa, ec, ed])
      expect(
        scan(
          `KEY=${base64(key.publicKey.export({ type: 'spki', format: 'der' }))}`
        )
      ).toEqual([]);
    for (let i = 0; i < 40; i++)
      expect(
        scan(`SIG=${base64(sign('sha256', randomBytes(8), ec.privateKey))}`)
      ).toEqual([]);
    expect(scan(`TRUST=${base64(store(0xfeedfeed, 2))}`)).toEqual([]);
  });
  it('a key in a PEM block is reported once', () => {
    const pem = rsa.privateKey.export({ type: 'pkcs8', format: 'pem' });
    expect(scan(pem.toString())).toEqual(['private-key:1']);
    expect(scan(JSON.stringify({ pem }))).toEqual(['private-key:1']);
  });
  it.each([
    ['escaped comment marks', (l: string) => `\\/\\/ ${l}`],
    ['a backslash behind each line', (l: string) => `${l}\\`],
    ['comment marks', (l: string) => `# ${l}`],
  ])('also with %s, and lines that are none of it', (_name, wrap) => {
    const [header, ...rest] = rsa.privateKey
      .export({ type: 'pkcs8', format: 'pem' })
      .toString()
      .trim()
      .split('\n');
    const text = [header!, 'Comment: "a', '', '', 'b c"', ...rest];
    expect(scan(text.map(wrap).join('\n')).slice(1)).toEqual([]);
  });
  it('a setting below a header in the documentation is a key of its own', () => {
    const header = '-----BEGIN PRIVATE ' + 'KEY-----';
    const key = base64(der(ec.privateKey, 'pkcs8'));
    expect(scan(`# begins with ${header} ...\nKEY=${key}`)).toContain(
      'private-key:2'
    );
  });
});

describe('base64 of a text with a key', () => {
  it('a JSON Web Key, WireGuard and age', () => {
    const jwk = JSON.stringify(ed.privateKey.export({ format: 'jwk' }));
    expect(scan(`jwk: ${base64(jwk)}`)).toEqual(['private-jwk:1']);
    const wg = `[Interface]\nPrivateKey = ${clamped()}\nAddress = 10.0.0.1/24\n`;
    expect(scan(`wg0.conf: ${base64(wg)}`)).toEqual(['wireguard-key:1']);
  });
  it('a text without a key', () => {
    const text = '[Interface]\nAddress = 10.0.0.1/24\nListenPort = 51820\n';
    expect(scan(`wg0.conf: ${base64(text.repeat(3))}`)).toEqual([]);
  });
});

describe('a key with a header, as other files write it', () => {
  const lines = encrypted.split('\n');
  it.each([
    ['an array on one line', JSON.stringify(lines)],
    ['a URL', `key=${encodeURIComponent(encrypted)}`],
    ['a form', `key=${new URLSearchParams({ a: encrypted }).toString()}`],
    ['echo', lines.map(l => `echo "${l}" >> key.pem`).join('\n')],
    ['a patch', lines.map(l => `+${l}`).join('\n')],
  ])('%s', (_name, text) => {
    expect(scan(text)).toEqual(['private-key:1']);
  });
  it('a format without lengths is reported as unverified, also with its end', () => {
    const random = randomBytes(64).toString('base64');
    // chance writes a word like this in one of some thousand keys
    const body = [`fake${random.slice(4, 64)}`, random.slice(64)];
    const name = 'NEBULA ED25519 PRIVATE ' + 'KEY-----';
    const text = [`-----BEGIN ${name}`, ...body, `-----END ${name}`];
    expect(scan(text.join('\n'))).toEqual(['private-key?:1']);
  });
  it('a JSON Web Key in a URL and in HTML', () => {
    const jwk = JSON.stringify(ed.privateKey.export({ format: 'jwk' }));
    expect(scan(`https://x.example/?k=${encodeURIComponent(jwk)}`)).toEqual([
      'private-jwk:1',
    ]);
    expect(scan(jwk.replaceAll('"', '&quot;'))).toEqual(['private-jwk:1']);
  });
});

describe('the output of wg genkey', () => {
  it('is reported as unverified when it is all that the file holds', () => {
    const key = clamped();
    expect(scan(`${key}\n`, 'privatekey')).toEqual(['wireguard-key?:1']);
    expect(scan(`${key}\n`, 'wg/publickey')).toEqual([]);
    expect(scan(`${key}\n${clamped()}\n`, 'privatekey')).toEqual([]);
  });
});

describe('what a line holds besides the header of a key', () => {
  const header = '-----BEGIN PRIVATE ' + 'KEY-----';
  const token = 'AKIA' + 'QZ7PLM4XW9RT2KVB';
  const fingerprints = (line: string, entropy = false) =>
    (
      scanLines([line], { path: 'x', entropy }) as (Finding & {
        fingerprint: string;
      })[]
    ).map(f => [f.ruleId, f.unverified, f.fingerprint] as const);
  it('a header that is not verified does not hide a key behind it', () => {
    const key = ec.privateKey.export({ type: 'pkcs8', format: 'pem' });
    const found = scan(`${header} ${JSON.stringify(key)}`);
    expect(found).toContain('private-key:1');
  });
  it('a piece of the body does not get into the fingerprint', () => {
    const line = (body: string) => `${header}${body}", "${token}`;
    const [a, b] = ['aB3dE5gH7jK9', 'Zz8yX6wV4uT2'].map(body =>
      fingerprints(line(body))
    );
    expect(a!.map(f => f[0])).toContain('aws-access-key-id');
    expect(a).toEqual(b);
  });
  it('the spans of a line are in order and never overlap', () => {
    const key = ec.privateKey
      .export({ type: 'pkcs8', format: 'pem' })
      .toString();
    const parts = [
      header,
      `${header}${'aB3dE5gH'.repeat(4)}`,
      JSON.stringify(key),
      base64(key),
      base64(der(ec.privateKey, 'pkcs8')),
      token,
      '"',
      ' ',
    ];
    for (let n = 0; n < parts.length ** 4; n++) {
      const line = [0, 1, 2, 3]
        .map(i => parts[Math.floor(n / parts.length ** i) % parts.length])
        .join('');
      const ctx = { lines: [line], index: 0, path: 'x', firstLine: 1 };
      let end = 0;
      for (const span of findSpans(line, ctx, n % 2 === 0)) {
        if (span.start < end || span.end <= span.start)
          expect.fail(`case ${n}: ${span.start}..${span.end} behind ${end}`);
        end = span.end;
      }
      expect(end, `case ${n}`).toBeLessThanOrEqual(line.length);
    }
  });
  it('the base64 of a header is a key with --entropy too', () => {
    const line = `token: ${base64(`${header}\n`)}`;
    const rules = fingerprints(line, true).map(f => f[0]);
    expect(rules).toEqual(fingerprints(line).map(f => f[0]));
  });
});

it('another secret on the line of a header without a body is still found', () => {
  const header = '-----BEGIN PRIVATE ' + 'KEY-----';
  const token = 'AKIA' + 'QZ7PLM4XW9RT2KVB';
  const body = base64(randomBytes(60));
  expect(scan(`${header}${body}", "${token}`)).toContain('aws-access-key-id:1');
});

describe('files that are keys', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ceviora-forms-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args],
      { cwd: dir, stdio: 'pipe' }
    );
  const run = async (...args: string[]) => {
    let out = '';
    const code = await runCli(['--show-details', ...args], {
      cwd: dir,
      stdout: (text: string) => (out += text),
      stderr: () => {},
    });
    const found = [
      ...out.matchAll(/^\[\w+\] (\S+)(?: \(unverified\))? +(\S+)/gm),
    ];
    return { code, found: found.map(m => `${m[1]} ${m[2]}`).sort() };
  };
  const pem = rsa.privateKey.export({ type: 'pkcs8', format: 'pem' });
  const files: Record<string, Buffer> = {
    'a.der': der(rsa.privateKey, 'pkcs8'),
    'b.key': der(ec.privateKey, 'sec1'),
    'c.jks': store(0xfeedfeed, 1),
    'd.jceks': store(0xcececece, 3),
    'e.txt': Buffer.from(`\ufeff${pem}`, 'utf16le'),
  };
  const others: Record<string, Buffer> = {
    'pub.der': rsa.publicKey.export({ type: 'spki', format: 'der' }),
    'trust.jks': store(0xfeedfeed, 2),
    'noise.dat': Buffer.concat([Buffer.from([0x30, 0x82]), randomBytes(900)]),
  };
  const expected = [
    'private-key a.der:1',
    'private-key b.key:1',
    'private-key e.txt:1',
    'private-key-store c.jks:1',
    'private-key-store d.jceks:1',
  ];

  it('are found in the working tree, and other binary files are not', async () => {
    for (const [name, data] of Object.entries({ ...files, ...others }))
      writeFileSync(join(dir, name), data);
    expect(await run()).toEqual({ code: 1, found: expected });
  });

  it('are found in the history after they were deleted', async () => {
    git('init', '-q');
    // the first commit is read whatever this says
    git('config', 'log.showRoot', 'false');
    const { 'e.txt': _utf16, ...binary } = files; // UTF-16 is read in the working tree only
    for (const [name, data] of Object.entries({ ...binary, ...others }))
      writeFileSync(join(dir, name), data);
    git('add', '-A');
    git('commit', '-qm', 'a');
    for (const name of Object.keys(binary)) unlinkSync(join(dir, name));
    git('add', '-A');
    git('commit', '-qm', 'b');
    expect(await run()).toEqual({ code: 0, found: [] });
    expect(await run('--history')).toEqual({
      code: 1,
      found: expected.filter(f => !f.includes('e.txt')),
    });
  });

  it('keep their fingerprint when the key in them changes', async () => {
    const fingerprint = async () => {
      let out = '';
      await runCli(['--show-details'], {
        cwd: dir,
        stdout: (text: string) => (out += text),
        stderr: () => {},
      });
      return /fingerprint: (\w+)/.exec(out)?.[1];
    };
    writeFileSync(join(dir, 'a.der'), der(rsa.privateKey, 'pkcs8'));
    const before = await fingerprint();
    writeFileSync(join(dir, 'a.der'), der(ed.privateKey, 'pkcs8'));
    expect(before).toMatch(/^[0-9a-f]{64}$/);
    expect(await fingerprint()).toBe(before);
  });
});

it('no bytes make keyIn throw', () => {
  const seeds = [
    der(rsa.privateKey, 'pkcs1'),
    der(ec.privateKey, 'sec1'),
    store(0xfeedfeed, 1),
    store(0xcececece, 2),
  ];
  for (const seed of seeds)
    for (let i = 0; i < 2_000; i++) {
      const b = Buffer.from(seed.subarray(0, 40 + (i % seed.length)));
      b[i % b.length]! ^= 1 << (i % 8);
      expect(() => keyIn(b)).not.toThrow();
    }
});

it('long lines and many keys do not make the scan slow', () => {
  const key = base64(der(ec.privateKey, 'pkcs8'));
  const inputs = [
    'MII'.repeat(100_000),
    `${key} `.repeat(3_000),
    Array(5_000).fill(key).join('\n'),
    `"${'Zm9v'.repeat(20)}", `.repeat(4_000),
    Array(8_000).fill('Zm9v'.repeat(19)).join('\n'),
    '%2F'.repeat(100_000),
    `echo "${'a'.repeat(60)}" `.repeat(4_000),
    `${'\\'.repeat(60)}"${'A'.repeat(60)}`.repeat(2_000),
    `-----BEGIN%20PRIVATE%20${'KEY-----'}`.repeat(8_000),
    '-----BEGIN+'.repeat(20_000),
    `${'", "'.repeat(60_000)}`,
  ];
  for (const [i, input] of inputs.entries()) {
    const before = process.threadCpuUsage();
    scan(input);
    const { user, system } = process.threadCpuUsage(before);
    expect((user + system) / 1000, `input ${i}`).toBeLessThan(2500);
  }
});

it('classify answers for bytes of any length', () => {
  for (let n = 0; n < 40; n++)
    for (const first of [0x30, 0x3f, 0x95, 0xc5])
      expect(() => classify(Buffer.alloc(n, first))).not.toThrow();
});

describe('what stands near a key', () => {
  const id = 'AKIA' + 'QZ7PLM4XW9RT2KVB';
  const secret = 'aB3dE5gH7jK9mN2pQ4rS6tU8vW1xY3zA5bC7dE9f';
  const at = (lines: string[]) => scan(lines.join('\n'));
  it.each([
    [3, true],
    [4, false],
  ])('an AWS key id %i lines away', (distance, found) => {
    const gap = Array(distance - 1).fill('name: x');
    const rule = 'aws-secret-access-key';
    for (const lines of [
      [`id: ${id}`, ...gap, `s: ${secret}`],
      [`s: ${secret}`, ...gap, `id: ${id}`],
    ])
      expect(at(lines).some(f => f.startsWith(rule))).toBe(found);
  });
  it('an example id in front of a real one on the line does not hide it', () => {
    const example = 'AKIA' + 'IOSFODNN7EXAMPLE';
    expect(
      at([`ids: ${example} ${id}`, `s: ${secret}`]).some(f =>
        f.startsWith('aws-secret-access-key')
      )
    ).toBe(true);
  });
  it.each([
    [40, 'gcp-service-account-key'],
    [41, 'private-key'],
  ])('service_account %i lines away', (distance, rule) => {
    const pem = ec.privateKey
      .export({ type: 'pkcs8', format: 'pem' })
      .toString();
    const lines = [
      '"type": "service_account"',
      ...Array(distance - 1).fill('"a": "b",'),
      `"private_key": ${JSON.stringify(pem)}`,
    ];
    expect(at(lines)).toEqual([`${rule}:${distance + 1}`]);
  });
});

describe('a commit that changes one line of a key', () => {
  const changed = (lines: string[], index: number) =>
    (
      scanLines(lines, { path: 'x', isNew: (i: number) => i === index }) as {
        line: number;
      }[]
    ).map(f => f.line);
  const pem = rsa.privateKey
    .export({ type: 'pkcs8', format: 'pem' })
    .toString()
    .trim()
    .split('\n');
  it('the line of its end', () => {
    expect(changed(pem, pem.length - 1)).toEqual([1]);
  });
  it('a line of a script that writes it', () => {
    expect(
      changed(
        pem.map(l => `echo "${l}" >> k`),
        3
      )
    ).toEqual([1]);
  });
  it('the last line of a .ppk file, and not the one behind it', () => {
    const ppk = [
      'PuTTY-User-' + 'Key-File-3: ssh-ed25519',
      'Encryption: none',
      'Comment: a',
      'Public-Lines: 1',
      randomBytes(36).toString('base64'),
      'Private-Lines: 1',
      randomBytes(36).toString('base64'),
      `Private-MAC: ${randomBytes(32).toString('hex')}`,
      'text',
    ];
    expect(changed(ppk, 7)).toEqual([1]);
    expect(changed(ppk, 8)).toEqual([]);
  });
});

it('a JSON Web Key in a long line, and one that is escaped as \\x22', () => {
  const jwk = JSON.stringify(ed.privateKey.export({ format: 'jwk' }));
  const other = JSON.stringify({ kid: 'x'.repeat(9_000), n: 1 });
  expect(scan(`{"keys":[${other},${jwk}]}`)).toEqual(['private-jwk:1']);
  expect(scan(jwk.replaceAll('"', '\\x22'))).toEqual(['private-jwk:1']);
});
