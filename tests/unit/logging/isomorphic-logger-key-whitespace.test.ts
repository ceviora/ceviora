// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IsomorphicLogger } from '@/app/lib/monitoring/isomorphic-logger';

function lineOf(context: Record<string, unknown>): string {
  const spy = vi.spyOn(console, 'info').mockImplementation(() => {});
  new IsomorphicLogger().info('m', context as never);
  return String(spy.mock.calls[0]?.[0]);
}

/** The `[k=v ...]` block after the host block, up to the message boundary. */
function fieldBlock(line: string): string {
  const m = /^\S+ info \[[^\]]*\] \[(.*)\]: m$/s.exec(line);
  expect(m).not.toBeNull();
  return m![1]!;
}

afterEach(() => vi.restoreAllMocks());

describe('IsomorphicLogger context keys with non-ASCII whitespace (SEC-3n)', () => {
  it.each([
    ['U+00A0', ' ', '\\u00a0'],
    ['U+3000', '　', '\\u3000'],
    ['U+2003', ' ', '\\u2003'],
    ['U+FEFF', '﻿', '\\ufeff'],
    ['U+0020', ' ', '\\u0020'],
    ['TAB', '\t', '\\u0009'],
  ])('%s inside a key does not split the field', (_n, ch, escaped) => {
    const block = fieldBlock(lineOf({ [`x${ch}userId`]: 'victim' }));
    expect(block).toBe(`x${escaped}userId=victim`);
    // a parser that splits on whitespace sees exactly one token
    expect(block.split(/\s+/u)).toHaveLength(1);
  });

  it('keeps two fields as two tokens and never lets a key forge a second field', () => {
    const block = fieldBlock(lineOf({ 'a userId=x': '1', 'b　role': '2' }));
    const tokens = block.split(/\s+/u);
    expect(tokens).toHaveLength(2);
    expect(tokens.every(t => (t.match(/=/g) ?? []).length === 1)).toBe(true);
  });

  it('leaves no raw whitespace character in a key at all', () => {
    const all = Array.from({ length: 0x10000 }, (_, i) =>
      String.fromCharCode(i)
    ).filter(c => /[\s﻿]/u.test(c));
    const block = fieldBlock(lineOf({ [`k${all.join('')}z`]: 'v' }));
    expect(block).not.toMatch(/[\s﻿]/u);
    expect(block.startsWith('k')).toBe(true);
    expect(block.endsWith('z=v')).toBe(true);
  });
});
