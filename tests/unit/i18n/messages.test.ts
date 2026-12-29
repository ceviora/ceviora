import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LOCALE,
  LOCALES,
  LOCALE_COOKIE,
  parseLocale,
  serializeLocaleCookie,
} from '@/app/lib/i18n/locale';
import { NAMESPACES, format, getMessages } from '@/app/lib/i18n/messages';

type Tree = { [key: string]: string | Tree };

function leaves(tree: Tree, prefix = ''): Map<string, string> {
  const out = new Map<string, string>();
  for (const [key, value] of Object.entries(tree)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'string') out.set(path, value);
    else for (const [k, v] of leaves(value, path)) out.set(k, v);
  }
  return out;
}

const placeholders = (s: string) =>
  [...s.matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort();
const tags = (s: string) =>
  [...s.matchAll(/<\/?(\w+)>/g)].map(m => m[0]).sort();

describe('locale', () => {
  it('既定は英語', () => {
    expect(DEFAULT_LOCALE).toBe('en');
    expect(LOCALES).toEqual(['ja', 'en']);
  });

  it.each([
    ['ja', 'ja'],
    ['en', 'en'],
    [undefined, 'en'],
    ['', 'en'],
    ['EN', 'en'],
    ['fr', 'en'],
    ['en; Path=/', 'en'],
    [42, 'en'],
  ])('parseLocale(%j) → %s（知らない値は既定に倒す）', (input, expected) => {
    expect(parseLocale(input)).toBe(expected);
  });

  it('cookie は Path=/・SameSite=Lax・1 年で、https のときだけ Secure', () => {
    expect(serializeLocaleCookie('en', false)).toBe(
      `${LOCALE_COOKIE}=en; Path=/; Max-Age=31536000; SameSite=Lax`
    );
    expect(serializeLocaleCookie('ja', true)).toMatch(/; Secure$/);
  });
});

describe('format', () => {
  it('{name} を埋め、無い名前は残す', () => {
    expect(format('{a} と {b}', { a: 1, b: 'x' })).toBe('1 と x');
    expect(format('{a} と {missing}', { a: 1 })).toBe('1 と {missing}');
  });

  it('値の中の {x} を再び展開しない', () => {
    expect(format('{a}{b}', { a: '{b}', b: 'B' })).toBe('{b}B');
  });

  it('prototype の名前を値として扱わない', () => {
    expect(format('{constructor}', {})).toBe('{constructor}');
  });
});

describe('辞書', () => {
  for (const [name, ns] of Object.entries(NAMESPACES)) {
    describe(name, () => {
      const ja = leaves(ns.ja as Tree);
      const en = leaves(ns.en as Tree);

      it('ja と en のキーが同じ', () => {
        expect([...en.keys()].sort()).toEqual([...ja.keys()].sort());
      });

      it('空の文言が無い', () => {
        for (const [key, value] of [...ja, ...en]) {
          expect(value.trim(), key).not.toBe('');
        }
      });

      it('{name} とタグが ja と en でそろう', () => {
        for (const [key, value] of ja) {
          const other = en.get(key) ?? '';
          expect(placeholders(other), key).toEqual(placeholders(value));
          expect(tags(other), key).toEqual(tags(value));
        }
      });
    });
  }

  it('getMessages は言語ごとに同じ参照を返す', () => {
    expect(getMessages('ja')).toBe(getMessages('ja'));
    expect(getMessages('en').nav.overview).toBe('Overview');
    expect(getMessages('ja').nav.overview).toBe('概要');
  });
});
