// @vitest-environment node
/** A key in a text that is one string of base64 (a Kubernetes Secret) is found whatever other base64 stands around it. */
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { isUnread } from '../../../cli/lib/private-key.mjs';
import { scanLines } from '../../../cli/lib/secret-scan.mjs';

const base64 = (data: string | Buffer) => Buffer.from(data).toString('base64');
const wrap = (text: string, width: number) =>
  text.match(new RegExp(`.{1,${width}}`, 'g'))!;
const NOTES =
  '# notes about the service, and how it is started again with the names of the hosts. '.repeat(
    2000
  );
const notes = (size: number) => base64(NOTES.slice(0, size)).replace(/=+$/, '');
const pem = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  .privateKey.export({ type: 'pkcs8', format: 'pem' })
  .toString();
/** base64 of `text`, with its "=" at the end or without one: the next line can only go on with the second. */
const padded = (text: string) =>
  base64(text + ' '.repeat(text.length % 3 ? 0 : 1));
const unpadded = (text: string) =>
  base64(text + '#'.repeat((3 - (text.length % 3)) % 3));
const accountText = JSON.stringify({
  type: 'service_account',
  private_key: generateKeyPairSync('rsa', {
    modulusLength: 2048,
  }).privateKey.export({ type: 'pkcs8', format: 'pem' }),
});
const settingsText = `# settings\npem: |\n${pem}`;
const account = padded(accountText);
const settings = padded(settingsText);
const tunnelText = () => {
  const key = randomBytes(32);
  key[0]! &= 248;
  key[31] = (key[31]! & 127) | 64;
  return `[Interface]\nPrivateKey = ${key.toString('base64')}\n`;
};
const tunnel = () => base64(tunnelText());
const age = base64(
  `${['AGE-SECRET', `KEY-1${'GFPYYSJZ'.repeat(6)}GFPQ4EGAEX`].join('-')}\n`
);
const found = (lines: string[], options = {}) =>
  scanLines(lines, { path: 'a.txt', ...options }).map(
    (f: { line: number }) => f.line
  );

it('among other values, for each number and form of them', () => {
  let seed = 7;
  const pick = <T>(list: T[]): T => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return list[(seed >> 8) % list.length]!;
  };
  const other = () => {
    const size = 60 + pick([...Array(90).keys()]);
    return pick([
      () => [base64(NOTES.slice(0, size))],
      () => [notes(size)],
      () => [base64(randomBytes(size))],
      () => wrap(notes(300 + size), pick([60, 64, 70, 76, 100, 128])),
    ])();
  };
  const forms: ((values: string[][]) => string)[] = [
    values => values.flat().join('\n'),
    values => values.map(lines => lines.join('\n')).join('\n\n'),
    values => JSON.stringify(values.flat(), null, 1),
    values =>
      values.map((lines, i) => `k${i}: |\n  ${lines.join('\n  ')}`).join('\n'),
  ];
  for (let i = 0; i < 800; i++) {
    const key = pick([account, settings, tunnel()]);
    const before = Array.from({ length: pick([0, 1, 2, 3]) }, other);
    const after = Array.from({ length: pick([0, 1, 2]) }, other);
    const text = pick(forms)([...before, [key], ...after]).split('\n');
    const at = text.findIndex(line => line.includes(key)) + 1;
    expect(found(text), `${text.map(line => line.length)}`).toEqual([at]);
    expect(isUnread(text)).toBe(false);
  }
});

describe('the forms that were missed before', () => {
  it('values that get shorter, with the key in the last one', () => {
    const text = notes(1000);
    const values = [text.slice(0, 120), text.slice(0, 100), tunnel()];
    expect(found(values)).toEqual([3]);
    expect(found(JSON.stringify(values, null, 1).split('\n'))).toEqual([4]);
  });
  it('an age key below a text that ends with a letter', () => {
    for (const size of [75, 78, 84, 90, 93, 96])
      expect(found([notes(size), age]), `${size}`).toEqual([2]);
  });
  it('a shorter value between others, and one behind a line of something else', () => {
    const wide = notes(1000).slice(0, 100);
    expect(found([wide, wide, tunnel(), wide])).toEqual([3]);
    expect(found([wide, 'k: v', tunnel()])).toEqual([3]);
  });
  it('escaped "/" at the begin of the text, and behind it', () => {
    for (const text of [
      `a???>>>?\n${pem}`,
      `${NOTES.slice(0, 70)}???\n${pem}`,
    ]) {
      const value = base64(text);
      expect(value).toContain('/');
      for (const slash of ['\\/', '\\u002f', '%2F'])
        expect(found([`{"k":"${value.replaceAll('/', slash)}"}`])).toEqual([1]);
    }
  });
  it('a key below random bytes, and below UTF-16', () => {
    for (const above of [
      randomBytes(96),
      Buffer.from(NOTES.slice(0, 48), 'utf16le'),
    ])
      expect(found([base64(above), tunnel()])).toEqual([2]);
  });
});

describe('values that are as long as the one with the key', () => {
  const ignore = ['# ceviora-credentials', 'ignore-next-line'].join('-');
  const padded = (width: number) => {
    // Without "=", and exactly as wide as the line above it.
    const text = tunnelText();
    return base64(
      `${NOTES.slice(0, (width / 4) * 3 - text.length - 1)}\n${text}`
    );
  };
  it('each one that has a key is reported on its own line', () => {
    const values = [padded(200), padded(200), padded(200)];
    expect(values.map(value => value.length)).toEqual([200, 200, 200]);
    expect(found(values)).toEqual([1, 2, 3]);
    expect(found(JSON.stringify(values, null, 1).split('\n'))).toEqual([
      2, 3, 4,
    ]);
    expect(found([notes(1000).slice(0, 200), values[0]!])).toEqual([2]);
  });
  it('an ignored one does not hide the key below it', () => {
    for (const above of [padded(200), notes(1000).slice(0, 200)])
      for (const blank of [[], ['']])
        expect(found([ignore, above, ...blank, padded(200)])).toEqual([
          3 + blank.length,
        ]);
  });
});

describe('a certificate and a key', () => {
  const ignore = ['# ceviora-credentials', 'ignore-next-line'].join('-');
  const mark = (name: string) => `-----${name} CERTIFICATE-----`;
  const certificateOf = (size: number) =>
    `${mark('BEGIN')}\n${wrap(base64(Buffer.alloc(size, 0x5a)), 64).join('\n')}\n${mark('END')}\n`;
  const certificate = certificateOf(300);
  // Longer than the values below it: a last line of wrapped base64 is a shorter one.
  const long = [
    unpadded(certificateOf(2400)),
    unpadded(pem + ' '.repeat(2400)),
  ];
  const scan = (values: string[], options = {}) =>
    scanLines(values, { path: 'a.txt', ...options }).map(
      (f: { line: number; unverified: boolean }) => [f.line, f.unverified]
    );
  it.each([60, 64, 70, 76, 1e6])(
    'in one file, as base64 in lines of %i, are reported once',
    width => {
      const lines = wrap(base64(certificate + pem), width);
      expect(scan(lines)).toEqual([[1, false]]);
      expect(scan(lines.map(line => `  "${line}" +`))).toEqual([[1, false]]);
      // The value below it is one of its own.
      expect(scan([...lines, '', tunnel()])).toEqual([
        [1, false],
        [lines.length + 2, false],
      ]);
      if (lines.length > 1)
        expect(scan(lines, { isNew: (i: number) => i > 0 })).toEqual([
          [1, false],
        ]);
    }
  );
  it.each([100, 128, 200, 340, 400, 512])(
    'in one file, as base64 in wide lines of %i, are found, and nothing is unsure',
    width => {
      const found = scan(wrap(base64(certificate + pem), width));
      expect(found[0]).toEqual([1, false]);
      expect(found.every(([, unverified]) => !unverified)).toBe(true);
    }
  );
  it('in two values: the one below is not a part of the one above', () => {
    for (const above of long)
      for (const below of [account, settings]) {
        expect(below.length).toBeLessThan(above.length);
        expect(scan([ignore, above, below])).toEqual([[3, false]]);
        expect(scan([ignore, above, '', below])).toEqual([[4, false]]);
        expect(scan([above, below], { isNew: (i: number) => i === 1 })).toEqual(
          [[2, false]]
        );
      }
    expect(scan([long[1]!, settings])).toEqual([
      [1, false],
      [2, false],
    ]);
  });
  it('in the values of an .env file, below each other', () => {
    for (const name of ['KUBECONFIG', 'CONFIG', 'KUBE_CONFIG'])
      for (const key of [account, settings])
        expect(scan([`CERT=${long[0]}`, `${name}=${key}`])).toEqual([
          [2, false],
        ]);
  });
});

it('a header without its key, below base64 that is no PEM text, is reported as not sure', () => {
  const header = base64(`# settings\n${pem.slice(0, 45)}`);
  const scan = (lines: string[]) =>
    scanLines(lines, { path: 'a.txt' }).map(
      (f: { line: number; unverified: boolean }) => [f.line, f.unverified]
    );
  expect(scan([header])).toEqual([[1, true]]);
  expect(scan([notes(900), header])).toEqual([[2, true]]);
});

it('values of one line that begin with the same text', () => {
  const plain = base64(NOTES.slice(0, 180));
  const key = base64(`${NOTES.slice(0, 100)}\n${tunnelText()}`);
  for (const values of [
    [plain, key],
    [plain.slice(0, 200), plain.slice(0, 100), key],
    [key.replace(/=+$/, ''), 'x', plain, 'x', key],
  ])
    expect(found([JSON.stringify(values)]).length, `${values.length}`).toBe(
      values[0] === plain || values.length === 3 ? 1 : 2
    );
});

it('a key that is not sure, below an ignored one that is as long', () => {
  const ignore = ['# ceviora-credentials', 'ignore-next-line'].join('-');
  const value = (first: number) => {
    const key = Buffer.alloc(32, 0x6b);
    key[0] = first;
    return base64(
      `# the key\n[Interface]\nPrivateKey = ${key.toString('base64')}\n#`
    ).replace(/=+$/, '');
  };
  expect(found([value(1)])).toEqual([1]);
  expect(found([ignore, value(1), value(3)])).toEqual([3]);
});

describe('in the history', () => {
  const jwk = base64(
    JSON.stringify(
      generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({
        format: 'jwk',
      })
    )
  );
  const keys = { tunnel: tunnel(), jwk, account, settings };
  it('a new value below and above old ones, and an old value', () => {
    const old = notes(1000).slice(0, 76);
    for (const key of Object.values(keys)) {
      const lines = [old, old, key, old];
      expect(found(lines, { isNew: i => i === 2 })).toEqual([3]);
      expect(found(lines, { isNew: i => i !== 2 })).toEqual([]);
    }
  });
  it('an old key, with new lines that are a part of its text or not', () => {
    // Without "=", so that the text can go on in the next line.
    const key = unpadded(settingsText);
    const lineOf = (count: number) => notes(4000).slice(0, count);
    const [wide, narrow] = [lineOf(key.length + 4), lineOf(76)];
    const same = lineOf(key.length);
    const last = (lines: string[]) =>
      found(lines, { isNew: (i: number) => i === lines.length - 1 });
    expect(last([key, wide])).toEqual([]);
    expect(last([key, 'name: value'])).toEqual([]);
    expect(last([key, narrow])).toEqual([1]);
    expect(last([key, '', narrow])).toEqual([1]);
    expect(last([key, narrow, narrow])).toEqual([]);
    expect(last([key, `+${same.slice(1)}`, narrow])).toEqual([1]);
    expect(last([same, 'x: y', key, narrow])).toEqual([3]);
    // What was read for the text at the end is not taken for the key, which has the same length.
    const begin = `# settings\n${pem.slice(0, 45)}`;
    const other = unpadded(pem + ' '.repeat(settingsText.length - pem.length));
    expect(other).toHaveLength(key.length);
    const lines = [base64(begin), key, 'x: y', other, narrow];
    expect(found(lines, { isNew: (i: number) => i === 0 || i === 4 })).toEqual([
      1,
    ]);
    // With "=" it ends in its line.
    expect(last([settings, narrow])).toEqual([]);
  });
  it('an old line that was made to keep the scan busy does not', () => {
    const start = notes(1000).slice(0, 64);
    for (const tail of [
      '\\\\n'.repeat(22),
      '\\\\\\n'.repeat(16),
      '\\\\n'.repeat(20_000),
      '\\'.repeat(60_000),
      '+'.repeat(60_000),
      '" + "'.repeat(20_000),
      `"${start}`.repeat(1000),
    ])
      for (const end of ['-', '!', '']) {
        const from = process.threadCpuUsage();
        found([`${start}${tail}${end}`, 'x'.repeat(9)], {
          isNew: i => i === 1,
        });
        const { user, system } = process.threadCpuUsage(from);
        expect((user + system) / 1000, tail.slice(0, 9)).toBeLessThan(400);
      }
  });
  it('takes no longer when most lines of a large file are old', () => {
    const texts = {
      text: wrap(notes(114_000), 76),
      random: wrap(base64(randomBytes(114_000)), 76),
      odd: wrap(base64(randomBytes(91_500)), 61),
    };
    for (const [name, lines] of Object.entries(texts)) {
      expect(lines.length).toBeGreaterThanOrEqual(2000);
      for (const isNew of [
        () => false, // only lines that were removed
        (i: number) => i % 40 === 0,
        (i: number) => i === lines.length - 1,
      ]) {
        const start = process.threadCpuUsage();
        found([...lines], { isNew });
        const { user, system } = process.threadCpuUsage(start);
        // About 50 ms, and about 900 ms when each old line is followed to the end of the text.
        expect((user + system) / 1000, name).toBeLessThan(300);
      }
    }
  });
});
