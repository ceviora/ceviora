import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  collectFixed,
  collectProduction,
  render,
} from '../../../scripts/lib/third-party-licenses.mjs';

const dir = join(__dirname, '../../../scripts/licenses');
const sources = JSON.parse(readFileSync(join(dir, 'sources.json'), 'utf8')) as {
  files: { file: string; url: string; fetchedAt: string; sha256: string }[];
};

describe('scripts/licenses の固定のファイル', () => {
  it('取得元・取得日・sha256 を記録し、中身が書き換わっていない', () => {
    expect(sources.files.length).toBeGreaterThan(0);
    for (const s of sources.files) {
      expect(s.url).toMatch(/^https:\/\/raw\.githubusercontent\.com\//);
      expect(s.fetchedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      const body = readFileSync(join(dir, s.file));
      expect(createHash('sha256').update(body).digest('hex')).toBe(s.sha256);
    }
  });

  it('spdx/ の本文はすべて sources.json に載っている', () => {
    const listed = sources.files.map(s => s.file);
    for (const f of readdirSync(join(dir, 'spdx')))
      expect(listed).toContain(`spdx/${f}`);
  });

  it('固定の項目（core-js / whatwg-fetch / Inter）は本文を持ち、著作権表示が出る', () => {
    const fixed = collectFixed(dir);
    expect(fixed.map(e => e.name).sort()).toEqual([
      'Inter (font)',
      'core-js',
      'whatwg-fetch',
    ]);
    for (const e of fixed) expect(e.files).toHaveLength(1);
    const text = render(fixed, { licensesDir: dir });
    expect(text).toContain('Denis Pushkarev');
    expect(text).toContain('The Inter Project Authors');
    expect(text).toContain('SIL Open Font License');
  });

  it('付録は SPDX の ID ごとに 1 回だけ入り、項目から参照する', () => {
    const pkgs = (name: string) => ({
      name,
      versions: ['1.0.0'],
      paths: [join(dir, 'no-such-dir')],
    });
    const entries = collectProduction({
      MIT: [pkgs('a'), pkgs('b'), pkgs('c')],
      ISC: [pkgs('d')],
      'Made-Up-1.0': [pkgs('e')],
    });
    const text = render(entries, { licensesDir: dir });
    expect(text.match(/^Appendix MIT$/gm)).toHaveLength(1);
    expect(text.match(/^Appendix ISC$/gm)).toHaveLength(1);
    expect(text.match(/Standard text: see Appendix MIT/g)).toHaveLength(3);
    // 標準の本文が無い ID は付録を作らず、URL で参照する
    expect(text).not.toContain('Appendix Made-Up-1.0');
    expect(text).toContain('https://spdx.org/licenses/Made-Up-1.0.html');
    expect(existsSync(join(dir, 'spdx', 'MIT.txt'))).toBe(true);
  });
});
