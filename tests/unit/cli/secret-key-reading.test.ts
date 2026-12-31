// @vitest-environment node
/** How the text of a private key is followed to its end, and how its format is told. Every key is made here. */
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { classify } from '../../../cli/lib/key-bytes.mjs';
import { oncePerLine } from '../../../cli/lib/key-text.mjs';
import { lastKeyLine } from '../../../cli/lib/private-key.mjs';
import { scanLines } from '../../../cli/lib/secret-scan.mjs';

const KEY = 'PRIVATE ' + 'KEY-----';
const pem = generateKeyPairSync('rsa', { modulusLength: 1024 })
  .privateKey.export({ type: 'pkcs8', format: 'pem' })
  .toString()
  .trim()
  .split('\n');
/** The findings when only line `at` is new: what a commit that replaced a key in place looks like. */
const changed = (lines: string[], at: number) =>
  (
    scanLines(lines, { path: 'x', isNew: (i: number) => i === at }) as {
      line: number;
    }[]
  ).map(f => f.line);

describe('a key whose body changed and whose header did not', () => {
  it('is found', () => {
    expect(changed(pem, 3)).toEqual([1]);
  });
  it('is found behind lines that are only a backslash', () => {
    const [header, ...body] = pem;
    const lines = [header!, 'Version: a', '', '', ...body].map(l => `${l}\\`);
    expect(changed(lines, 6)).toEqual([1]);
  });
  it('is found behind comment marks that are escaped', () => {
    expect(
      changed(
        pem.map(l => `\\/\\/ ${l}`),
        3
      )
    ).toEqual([1]);
  });
  it('is not reported again for a change below it, also without its end', () => {
    const lines = [...pem.slice(0, -1), 'some other text', 'a new line'];
    expect(changed(lines, lines.length - 1)).toEqual([]);
    expect(lastKeyLine(lines, 0)).toBe(pem.length - 2);
  });
  it('ends at a line that is only a backslash when no header goes on there', () => {
    expect(lastKeyLine([pem[0]!, pem[1]!, '\\', pem[2]!], 0)).toBe(1);
  });
});

describe('classify', () => {
  /** An OpenPGP packet with a new header; `size` bytes hold its length. */
  const packet = (tag: number, body: Buffer, size: 1 | 2 | 5) => {
    const n = body.length;
    const length =
      size === 1
        ? [n]
        : size === 2
          ? [((n - 192) >> 8) + 192, (n - 192) & 255]
          : [255, 0, 0, n >> 8, n & 255];
    return Buffer.concat([Buffer.from([0xc0 | tag, ...length]), body]);
  };
  it.each([
    [1, 100],
    [2, 300],
    [5, 300],
  ] as const)('OpenPGP with a length of %i bytes', (size, n) => {
    const key = packet(5, randomBytes(n), size);
    const name = packet(13, randomBytes(20), 1);
    expect(classify(Buffer.concat([key, name]))).toBe('openpgp');
    expect(classify(key.subarray(0, -1))).toBeNull();
    expect(classify(Buffer.concat([key, Buffer.from([0])]))).toBeNull();
  });
  it('OpenPGP that begins with another packet, or has a partial length', () => {
    expect(classify(packet(6, randomBytes(100), 1))).toBeNull();
    const partial = packet(5, randomBytes(100), 1);
    partial[1] = 0xe6;
    expect(classify(partial)).toBeNull();
  });
  it('OpenPGP with an old header', () => {
    const old = (type: number, ...length: number[]) =>
      Buffer.concat([
        Buffer.from([0x80 | (5 << 2) | type, ...length]),
        randomBytes(100),
      ]);
    expect(classify(old(0, 100))).toBe('openpgp');
    expect(classify(old(1, 0, 100))).toBe('openpgp');
    expect(classify(old(2, 0, 0, 0, 100))).toBe('openpgp');
    expect(classify(old(3))).toBeNull(); // no length at all
    expect(classify(old(1, 0, 99))).toBeNull();
  });
  it('DER', () => {
    const der = Buffer.from(pem.slice(1, -1).join(''), 'base64');
    expect(classify(der)).toBe('der');
    expect(classify(der.subarray(0, -1))).toBeNull();
    const body = randomBytes(60);
    for (const head of [[0x80], [0x85, 0, 0, 0, 0, 60], [0x84]])
      expect(
        classify(Buffer.concat([Buffer.from([0x30, ...head]), body])),
        String(head)
      ).toBeNull();
  });
  it('OpenSSH that ends too early', () => {
    const start = Buffer.from('openssh-key-v1\0');
    expect(classify(Buffer.concat([start, Buffer.alloc(17)]))).toBeNull();
    expect(classify(Buffer.concat([start, randomBytes(60)]))).toBeNull();
  });
});

it('a line is read again when it stands in another array, so callers copy what they change', () => {
  let reads = 0;
  const length = oncePerLine((line: string) => (reads++, line.length));
  const lines = ['ab'];
  expect([length(lines, 0), length(lines, 0), reads]).toEqual([2, 2, 1]);
  expect([length(['abc'], 0), reads]).toEqual([3, 2]);
});

it('many words that look like an AWS secret key do not make the scan slow', () => {
  const word = `${'aB3dE5gH'.repeat(5)} `;
  const before = process.threadCpuUsage();
  scanLines([word.repeat(25_000)], { path: 'x' });
  const { user, system } = process.threadCpuUsage(before);
  expect((user + system) / 1000).toBeLessThan(2500);
});
