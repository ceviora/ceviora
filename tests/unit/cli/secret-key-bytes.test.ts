// @vitest-environment node
/** What the bytes of a file or of base64 are: each format that is a key, and what looks like it and is none. */
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { keyIn } from '../../../cli/lib/key-bytes.mjs';
import { isUnread } from '../../../cli/lib/private-key.mjs';
import {
  isIncomplete,
  runCli,
  scanLines,
} from '../../../cli/lib/secret-scan.mjs';

type Finding = { ruleId: string; unverified: boolean; line: number };
const scan = (text: string, path = 'config.txt') =>
  (scanLines(text.split('\n'), { path }) as Finding[]).map(
    f => `${f.ruleId}${f.unverified ? '?' : ''}:${f.line}`
  );
const hex = (text: string) => Buffer.from(text, 'hex');
/** A DER element. */
const tlv = (tag: number, ...content: Buffer[]) => {
  const body = Buffer.concat(content);
  const size =
    body.length < 128
      ? [body.length]
      : [0x82, body.length >> 8, body.length & 255];
  return Buffer.concat([Buffer.from([tag, ...size]), body]);
};
const seq = (...content: Buffer[]) => tlv(0x30, ...content);
const int = (...bytes: number[]) => tlv(2, Buffer.from(bytes));
const number = () => tlv(2, Buffer.from([1]), randomBytes(20));
const octets = (size: number) => tlv(4, randomBytes(size));

const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const ed = generateKeyPairSync('ed25519');
const pkcs8 = (pair: typeof rsa) =>
  pair.privateKey.export({ type: 'pkcs8', format: 'der' });
const spki = (pair: typeof rsa) =>
  pair.publicKey.export({ type: 'spki', format: 'der' });
const base64 = (data: string | Buffer) => Buffer.from(data).toString('base64');
const randomWireguardKey = () => {
  const key = randomBytes(32);
  key[0]! &= 248;
  key[31] = (key[31]! & 127) | 64;
  return key.toString('base64');
};

/** A PKCS#12 file with one bag: 1 and 2 hold a private key, 3 a certificate. */
const p12 = (bag: number) =>
  seq(int(3), seq(hex(`060b2a864886f70d010c0a010${bag}`), octets(60)));
/** The same with the indefinite length that BER allows. */
const p12Ber = (bag: number) =>
  Buffer.concat([hex('3080'), p12(bag).subarray(2), hex('0000')]);
const packet = (head: number[], version: number) =>
  Buffer.concat([Buffer.from([...head, version]), randomBytes(199)]);

describe('keyIn', () => {
  it.each<[string, Buffer, string | null]>([
    [
      'PKCS#8 with a passphrase',
      ec.privateKey.export({
        type: 'pkcs8',
        format: 'der',
        cipher: 'aes-256-cbc',
        passphrase: 'x',
      }),
      'key',
    ],
    [
      'another encrypted value',
      seq(seq(hex('06092a864886f70d010101')), octets(40)),
      null,
    ],
    ['DSA', seq(int(0), ...[1, 2, 3, 4, 5].map(number)), 'key'],
    ['five numbers', seq(int(0), ...[1, 2, 3, 4].map(number)), null],
    ['a TPM key', seq(hex('06066781050a0103'), octets(60)), 'key'],
    ['another object', seq(hex('06066781050a0104'), octets(60)), null],
    ['SEC1', seq(int(1), octets(32), tlv(0xa0, octets(30))), 'key'],
    [
      'SEC1 that is too short',
      seq(int(1), octets(20), tlv(0xa0, octets(30))),
      null,
    ],
    ['PKCS#12 with a key', p12(1), 'store'],
    ['PKCS#12 with an encrypted key', p12(2), 'store'],
    ['PKCS#12 with a certificate only', p12(3), null],
    ['PKCS#12 of indefinite length', p12Ber(2), 'store'],
    ['PKCS#12 of indefinite length, a certificate', p12Ber(3), null],
    ['OpenPGP, old header', packet([0x95, 0, 200], 4), 'key'],
    ['OpenPGP, new header', packet([0xc5, 0xc0, 8], 4), 'key'],
    [
      'OpenPGP, new header with five bytes',
      packet([0xc5, 0xff, 0, 0, 0, 200], 6),
      'key',
    ],
    ['OpenPGP, a public key', packet([0x99, 0, 200], 4), null],
    ['OpenPGP, a version that does not exist', packet([0x95, 0, 200], 9), null],
    ['something behind a key', Buffer.concat([pkcs8(ec), hex('0000')]), null],
    ['a public key', spki(rsa), null],
  ])('%s', (_name, bytes, kind) => {
    expect(keyIn(bytes)).toBe(kind);
  });
});

describe('a key in base64 is found whatever stands near it', () => {
  const pub = base64(spki(rsa));
  const key = base64(pkcs8(rsa));
  const other = base64(pkcs8(ec));
  it.each<[string, string, string[]]>([
    ['below a public key', `${pub}\n${key}`, ['private-key:2']],
    [
      'with labels',
      `public key:\n${pub}\nprivate key:\n${key}`,
      ['private-key:4'],
    ],
    ['folded YAML', `a: >\n  ${pub}\nb: >\n  ${key}`, ['private-key:4']],
    ['an array', JSON.stringify([pub, key]), ['private-key:1']],
    ['a CSV', `${pub},${key}`, ['private-key:1']],
    ['arguments', `Pay("${pub}", "${key}")`, ['private-key:1']],
    ['SQL', `BEGIN INSERT INTO k VALUES ('${key}')`, ['private-key:1']],
    ['a managed block', `# BEGIN MANAGED BLOCK\n${key}`, ['private-key:2']],
    ['two keys', `${key}\n${other}`, ['private-key:1', 'private-key:2']],
  ])('%s', (_name, text, found) => {
    expect(scan(text)).toEqual(found);
  });
  it.each(['KEY', 'PUBLIC KEY', 'CERTIFICATE', 'PKCS8 KEY', 'RSA KEY'])(
    'below the header "%s", which nothing else reports',
    label => {
      const body = key.match(/.{1,64}/g)!;
      expect(
        scan(
          [`-----BEGIN ${label}-----`, ...body, `-----END ${label}-----`].join(
            '\n'
          )
        )
      ).toEqual(['private-key:2']);
    }
  );
  it('below a sentence with the header of a private key', () => {
    const header = '-----BEGIN PRIVATE ' + 'KEY-----';
    expect(
      scan(`${header}\nThe key itself comes next, without a header.\n${key}`)
    ).toContain('private-key:3');
  });
  const jwk = base64(JSON.stringify(ed.privateKey.export({ format: 'jwk' })));
  const conf = base64(
    `# the settings of the service, version 3\nkey: ${key}\nname: example\n`
  );
  it.each<[string, (text: string) => string]>([
    ['folded YAML', text => `cert: >\n  ${pub}\nk: >\n  ${text}`],
    ['the line below', text => `${pub}\n${text}`],
    ['an array', text => JSON.stringify([pub, text])],
    ['a CSV', text => `${pub},${text}`],
    ['arguments', text => `f(\n "${pub}",\n "${text}"\n)`],
    ['two commands', text => `echo "${pub}" > a\necho "${text}" > b`],
    ['a patch', text => `+${text}`],
  ])('also when the base64 is that of a text: %s', (_name, wrap) => {
    expect(scan(wrap(jwk)).map(f => f.split(':')[0])).toEqual(['private-jwk']);
    expect(scan(wrap(conf)).map(f => f.split(':')[0])).toEqual(['private-key']);
  });
  it('behind the end of a certificate on the same line', () => {
    const pem = `-----BEGIN CERTIFICATE-----\\n${pub}\\n-----END CERTIFICATE-----`;
    expect(scan(`{"c":"${pem}","k":"${key}"}`)).toEqual(['private-key:1']);
  });
  const text = (size: number) =>
    base64(`# notes ${'about the service '.repeat(9)}`.slice(0, size));
  const wireguard = () =>
    base64(`[Interface]\nPrivateKey = ${randomWireguardKey()}\n`);
  it.each([33, 34, 35, 44, 45, 60, 90, 91, 96, 300, 1200])(
    'next to the base64 of %i characters of text, and there it is reported',
    size => {
      const other = base64(
        Buffer.from('設定の説明 and text. '.repeat(60)).subarray(0, size)
      );
      const long =
        text(size).length < size ? base64('x '.repeat(size / 2)) : '';
      for (const near of [text(size), other, long].filter(Boolean))
        for (const value of [jwk, conf, wireguard()]) {
          const lines = (form: string) =>
            scan(form).map(f => Number(f.split(':')[1]));
          for (const form of [
            `${near}\n${value}`,
            `A=${near}\nKEY=${value}`,
            `${near}\nKEY=${value}`,
            `${near.replace(/.{76}/g, '$&\n')}\n${value}`,
          ])
            expect(lines(form)).toEqual([form.split('\n').length]);
          for (const form of [
            `${near},${value}`,
            `${near} ${value}`,
            `main,${near},${value}`,
            JSON.stringify([near, value]),
          ])
            expect(lines(form)).toEqual([1]);
        }
    }
  );
  it.each([
    ['a comment that is not ASCII', '# 本番の設定ファイルです\n'],
    ['a byte order mark', '\ufeff'],
  ])('in a text that begins with %s', (_name, begin) => {
    for (const cut of ['', '\u3042', 'x'])
      expect(scan(`c: ${base64(`${begin}${cut}\nkey: ${key}\n`)}`)).toEqual([
        'private-key:1',
      ]);
  });
  it('a word below wrapped base64 that needs no "="', () => {
    let pair = ec;
    while (pkcs8(pair).length % 3 !== 0)
      pair = generateKeyPairSync('rsa', { modulusLength: 2048 }) as typeof ec;
    const wrapped = base64(pkcs8(pair)).match(/.{1,64}/g)!;
    for (const word of ['EOF', 'Thanks', 'a'])
      expect(scan(['<<', ...wrapped, word].join('\n'))).toEqual([
        'private-key:2',
      ]);
  });
  it('escaped "/" and "+", and strings that are added', () => {
    for (let i = 0; i < 40; i++) {
      const text = base64(pkcs8(generateKeyPairSync('ed25519')));
      const forms = [
        text.replaceAll('/', '\\/'),
        text.replaceAll('+', '\\u002B'),
        encodeURIComponent(text),
      ];
      for (const form of forms)
        expect(scan(`{"k":"${form}"}`)).toEqual(['private-key:1']);
    }
    const parts = key.match(/.{1,64}/g)!;
    expect(scan(`k = "${parts.join('\\n" + "')}"`)).toEqual(['private-key:1']);
  });
  it('a key store of indefinite length', () => {
    expect(scan(`KEYSTORE=${base64(p12Ber(2))}`)).toEqual([
      'private-key-store:1',
    ]);
  });
  it('the lines of a script that writes a key without a passphrase are one key', () => {
    for (const pair of [rsa, ec]) {
      const pem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' });
      const lines = pem.toString().trim().split('\n');
      expect(scan(lines.map(l => `echo "${l}" >> k`).join('\n'))).toEqual([
        'private-key:1',
      ]);
    }
  });
});

describe('forms that were fixed for 0.2.4', () => {
  it('a JSON Web Key with spaces around the colon', () => {
    const jwk = JSON.stringify(ed.privateKey.export({ format: 'jwk' }));
    expect(scan(jwk.replaceAll('":"', '" : "'))).toEqual(['private-jwk:1']);
    // as JavaScript writes it, without quotes around the names
    const { crv, d, x } = JSON.parse(jwk);
    for (const space of ['  ', '\t'])
      expect(
        scan(`{kty: "OKP", crv: "${crv}", d${space}: "${d}", x: "${x}"}`)
      ).toEqual(['private-jwk:1']);
  });
  it('the base64 of an age key', () => {
    const secret = ['AGE-SECRET', `KEY-1${'GFPYYSJZ'.repeat(6)}GFPQ4EGAEX`];
    const text = `# created: 2027-01-01\n${secret.join('-')}\n`;
    expect(scan(`key.txt: ${base64(text)}`)).toEqual(['age-secret-key:1']);
  });
  it('a patch that adds the lines of a script', () => {
    const pem = ec.privateKey.export({ type: 'pkcs8', format: 'pem' });
    const lines = pem.toString().trim().split('\n');
    expect(scan(lines.map(l => `+echo "${l}" >> k`).join('\n'))).toEqual([
      'private-key:1',
    ]);
  });
  it('a patch that adds indented base64', () => {
    const lines = base64(pkcs8(rsa)).match(/.{1,64}/g)!;
    const patch = ['+key: |', ...lines.map(l => `+  ${l}`)].join('\n');
    expect(scan(patch, 'a.patch')).toEqual(['private-key:2']);
  });
  it('a header that nothing follows is no service account key', () => {
    const header = '-----BEGIN PRIVATE ' + 'KEY-----';
    const text = (key: string) =>
      JSON.stringify({ type: 'service_account', private_key: key });
    const pem = rsa.privateKey.export({ type: 'pkcs8', format: 'pem' });
    expect(scan(text(pem.toString()))).toEqual(['gcp-service-account-key:1']);
    expect(scan(text(`${header}\n`))).not.toContain(
      'gcp-service-account-key:1'
    );
  });
});

describe('base64 that is made to be read again and again', () => {
  const size = 256 * 1024;
  const printable = base64('abcdefghij klmnop'.repeat(3)).slice(0, 64);
  const der = () =>
    base64(Buffer.concat([hex('308301'), randomBytes(45)])).slice(0, 64);
  const store = () => `/u3+7Q${printable.slice(0, 58)}`;
  it.each<[string, () => string, string]>([
    ['lines of text', () => `${printable}\nQUJD\n`, ''],
    ['an array of text', () => `${printable}","QUJD","`, '["'],
    ['lines of DER', () => `${der()}\nQUJD\n`, ''],
    ['an array of DER', () => `${der()}","QUJD","`, '["'],
    ['lines of a key store', () => `${store()}\nQUJD\n`, ''],
    ['an array that is cut each time', () => `${printable}","!!","`, '["'],
    ['text between ";"', () => `${printable};`, ''],
    ['text between tags', () => `${printable}</v><v>`, ''],
    ['DER between tags', () => `<v>${der()}</v>`, ''],
    ['escaped "/"', () => `MIGH${'\\/'.repeat(46)} `, ''],
    ['spaces', () => `${printable}${' '.repeat(2000)}\\n`, ''],
    [
      'empty lines, escaped',
      () => `${der().slice(0, 49)}${'\\n'.repeat(1000)}`,
      '',
    ],
    ['empty lines', () => `${der().slice(0, 49)}${'\r'.repeat(1000)}`, ''],
  ])('%s', (_name, part, start) => {
    let text = start;
    while (text.length < size) text += part();
    const before = process.threadCpuUsage();
    scan(text);
    const { user, system } = process.threadCpuUsage(before);
    expect((user + system) / 1000).toBeLessThan(2500);
  });
  it.each([64, 76])('wrapped texts and binaries are read whole (%i)', width => {
    const japanese = '<p>設定の説明。Set the value, then restart.</p>\n';
    const binary = () =>
      Buffer.concat([
        randomBytes(90),
        Buffer.from('some text in a program, as a string. '.repeat(4)),
      ]);
    for (const data of [
      ...[30, 70, 400].map(kb => Buffer.from(japanese.repeat(kb * 16))),
      Buffer.concat(Array.from({ length: 600 }, binary)),
    ]) {
      const lines = base64(data).match(new RegExp(`.{1,${width}}`, 'g'))!;
      expect(scanLines(lines, { path: 'mail.eml' })).toEqual([]);
      expect(isUnread(lines)).toBe(false);
    }
  });
  // enough of them to use up what is read, then a real key
  const crowd = () => {
    const lines = Array.from({ length: 4000 }, () => der().slice(0, 56));
    return [...lines, '', ...base64(pkcs8(rsa)).match(/.{1,64}/g)!].join('\n');
  };
  it.each([
    ['as it is', (text: string) => text],
    ['in base64', (text: string) => `data: ${base64(text)}`],
  ])('what is left unread is told, %s', async (_name, wrap) => {
    const dir = mkdtempSync(join(tmpdir(), 'ceviora-unread-'));
    const git = (...args: string[]) =>
      execFileSync(
        'git',
        ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args],
        { cwd: dir, stdio: 'pipe' }
      );
    const run = async (...args: string[]) => {
      let text = '';
      const write = (chunk: string) => (text += chunk);
      const code = await runCli(args, {
        cwd: dir,
        stdout: write,
        stderr: write,
      });
      return { code, text };
    };
    try {
      git('init', '-q');
      writeFileSync(join(dir, 'crowd.txt'), wrap(crowd()));
      git('add', '-A');
      const tree = await run('--show-details');
      expect(tree.code).toBe(2);
      expect(tree.text).toContain('too much base64');
      expect(tree.text).toContain('not read: crowd.txt');
      git('commit', '-qm', 'a');
      git('rm', '-q', 'crowd.txt');
      git('commit', '-qm', 'b');
      expect((await run()).code).toBe(0);
      const history = await run('--history', '--show-details');
      expect(history.code).toBe(2);
      expect(history.text).toMatch(/not read: crowd\.txt \(commit \w{12}\)/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('the names of the files that were not read can add no line to a CI log', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ceviora-names-'));
    try {
      const text = crowd();
      writeFileSync(join(dir, '!\n::warning::x\u001b[31m.txt'), text);
      for (let i = 0; i < 24; i++) writeFileSync(join(dir, `${i}.txt`), text);
      let err = '';
      const code = await runCli(['--show-details'], {
        cwd: dir,
        stdout: () => {},
        stderr: (chunk: string) => (err += chunk),
      });
      expect(code).toBe(2);
      expect(err).toContain('warning');
      expect(err).not.toMatch(/^::/m);
      expect(err).not.toContain('\u001b');
      expect(err.match(/not read: /g)).toHaveLength(20);
      expect(err).toContain('... and 5 more');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('what is left unread makes the scan incomplete', () => {
    const none = { unreadable: 0, skippedLarge: 0, unreadBlobs: 0 };
    expect(isIncomplete({ ...none, unreadText: 0 })).toBe(false);
    expect(isIncomplete({ ...none, unreadText: 1 })).toBe(true);
  });
});
