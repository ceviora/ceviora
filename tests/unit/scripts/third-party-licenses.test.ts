import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  authorName,
  buildEntries,
  checkEntries,
  collectProduction,
  compareVersions,
  readLicenseFiles,
  render,
  sortEntries,
} from '../../../scripts/lib/third-party-licenses.mjs';

let root: string;
const put = (rel: string, text: string) => {
  const file = join(root, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
};
const pkg = (name: string, files: Record<string, string>) => {
  const dir = join(root, 'pkgs', name.replace('/', '+'));
  mkdirSync(dir, { recursive: true });
  for (const [f, text] of Object.entries(files))
    writeFileSync(join(dir, f), text);
  return dir;
};
const sections = (text: string) =>
  text
    .split(/^={80}$/m)
    .slice(1)
    .map(s => s.trim());

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'tpl-'));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('readLicenseFiles', () => {
  it('LICENSE / LICENCE / COPYING / NOTICE 系だけを名前順に読み、改行をそろえる', () => {
    const dir = pkg('files', {
      'NOTICE.txt': 'notice\r\n',
      'LICENSE-MIT': 'mit text\r\n',
      LICENCE: 'british',
      copying: 'gpl-ish',
      'README.md': 'not a license',
      'license-checker.js': 'code',
    });
    expect(readLicenseFiles(dir)).toEqual([
      { name: 'LICENCE', text: 'british' },
      { name: 'LICENSE-MIT', text: 'mit text' },
      { name: 'NOTICE.txt', text: 'notice' },
      { name: 'copying', text: 'gpl-ish' },
    ]);
  });

  it('ディレクトリが無ければ空を返す', () => {
    expect(readLicenseFiles(join(root, 'nope'))).toEqual([]);
  });
});

describe('authorName', () => {
  it('メールアドレスと URL を外して名前だけにする', () => {
    expect(
      authorName('Isaac Z. Schlueter <i@izs.me> (http://blog.izs.me/)')
    ).toBe('Isaac Z. Schlueter');
    expect(authorName('Jane Doe jane@example.com https://example.com')).toBe(
      'Jane Doe'
    );
    expect(authorName('The Babel Team')).toBe('The Babel Team');
    expect(authorName('<a@b.c>')).toBeUndefined();
    expect(authorName(undefined)).toBeUndefined();
  });
});

describe('compareVersions', () => {
  it('semver は数値で比べる（1.10.0 は 1.9.0 より後）', () => {
    const v = ['1.10.0', '1.9.0', '1.2.0', '10.0.0', '2.0.0'];
    expect(v.sort(compareVersions)).toEqual([
      '1.2.0',
      '1.9.0',
      '1.10.0',
      '2.0.0',
      '10.0.0',
    ]);
  });
  it('semver でないものは文字で比べる', () => {
    expect(compareVersions('a', 'b')).toBe(-1);
    expect(compareVersions('', '1.0.0')).toBe(-1);
  });
});

describe('collectProduction / render', () => {
  const report = () => ({
    MIT: [
      {
        name: 'zeta',
        versions: ['1.0.0'],
        paths: [pkg('zeta', { LICENSE: 'Copyright (c) Zeta' })],
        author: 'Z Author <z@example.com> (https://z.example)',
        homepage: 'https://zeta.example',
      },
      {
        name: 'alpha',
        versions: ['1.10.0', '1.9.0'],
        paths: [
          pkg('alpha110', { LICENSE: 'Copyright (c) Alpha ten' }),
          pkg('alpha19', { LICENSE: 'Copyright (c) Alpha nine' }),
        ],
      },
    ],
    'Apache-2.0': [
      {
        name: '@scope/beta',
        versions: ['3.0.0'],
        paths: [pkg('beta', { LICENSE: 'Apache text', NOTICE: 'beta notice' })],
      },
      { name: 'bare', versions: ['0.1.0'], paths: [pkg('bare', {})] },
    ],
    '(MPL-2.0 OR Apache-2.0)': [
      {
        name: 'dompurify',
        versions: ['3.0.0'],
        paths: [pkg('dompurify', { LICENSE: 'dual text' })],
      },
    ],
    '(MIT OR GPL-3.0-or-later)': [
      {
        name: 'jszip',
        versions: ['3.0.0'],
        paths: [pkg('jszip', { LICENSE: 'dual text 2' })],
      },
    ],
  });
  const build = (r = report()) => sortEntries(collectProduction(r));

  it('名前、次に版を数値で並べ、同じ名前の複数の版を別々に出す', () => {
    expect(build().map(e => `${e.name}@${e.version}`)).toEqual([
      '@scope/beta@3.0.0',
      'alpha@1.9.0',
      'alpha@1.10.0',
      'bare@0.1.0',
      'dompurify@3.0.0',
      'jszip@3.0.0',
      'zeta@1.0.0',
    ]);
  });

  it('入力の順や 2 回の実行で出力が変わらない（時刻を含まない）', () => {
    const a = render(build());
    const reversed = Object.fromEntries(
      Object.entries(report()).reverse()
    ) as ReturnType<typeof report>;
    expect(render(build(reversed))).toBe(a);
    expect(a).not.toMatch(/\d{4}-\d{2}-\d{2}/);
  });

  it('作者はメールアドレスと URL を外した名前だけを出す', () => {
    const text = render(build());
    expect(text).toContain('zeta 1.0.0\nLicense: MIT\nAuthor: Z Author\n');
    expect(text).not.toContain('z@example.com');
    expect(text).not.toContain('z.example');
    expect(text).toContain('Homepage: https://zeta.example');
    // 著者の無いパッケージには Author 行を出さない
    expect(text).not.toContain('Author: undefined');
  });

  it('版ごとに、その版の LICENSE の本文を対応させる', () => {
    const blocks = sections(render(build()));
    const find = (head: string) => blocks.find(b => b.startsWith(head))!;
    expect(find('alpha 1.9.0')).toContain('Alpha nine');
    expect(find('alpha 1.9.0')).not.toContain('Alpha ten');
    expect(find('alpha 1.10.0')).toContain('Alpha ten');
    expect(find('@scope/beta 3.0.0')).toContain('[NOTICE]\nbeta notice');
    expect(find('zeta 1.0.0')).toContain('[LICENSE]\nCopyright (c) Zeta');
  });

  it('二重ライセンスは選んだ方を Used under に出す', () => {
    const blocks = sections(render(build()));
    expect(blocks.find(b => b.startsWith('dompurify'))).toContain(
      'Used under: Apache-2.0'
    );
    expect(blocks.find(b => b.startsWith('jszip'))).toContain(
      'Used under: MIT'
    );
  });

  it('ライセンスのファイルが無い項目は標準の本文の場所を書き、Copyright の行を作らない', () => {
    const text = render(build());
    const bare = sections(text).find(b => b.startsWith('bare'))!;
    expect(bare).toContain('(no license file in the package)');
    expect(bare).toContain(
      'Standard text: https://spdx.org/licenses/Apache-2.0.html'
    );
    expect(bare).not.toMatch(/copyright/i);
  });

  it('標準の本文のファイルがあれば付録に 1 回だけ入れ、項目から参照する', () => {
    const dir = join(root, 'licenses-dir');
    mkdirSync(join(dir, 'spdx'), { recursive: true });
    writeFileSync(join(dir, 'spdx', 'ISC.txt'), 'ISC standard body\n');
    const entries = sortEntries(
      collectProduction({
        ISC: [
          { name: 'a', versions: ['1.0.0'], paths: [pkg('a', {})] },
          { name: 'b', versions: ['1.0.0'], paths: [pkg('b', {})] },
        ],
      })
    );
    const text = render(entries, { licensesDir: dir });
    expect(text.match(/Standard text: see Appendix ISC/g)).toHaveLength(2);
    expect(text.match(/ISC standard body/g)).toHaveLength(1);
    expect(text).toContain('Appendix: standard license texts');
  });

  it('paths が無い・空の入力でも落ちない', () => {
    expect(collectProduction({})).toEqual([]);
    expect(
      collectProduction({ MIT: [{ name: 'x', versions: ['1.0.0'] }] })[0].files
    ).toEqual([]);
    expect(render([])).toContain('(0 entries');
  });
});

describe('buildEntries（--prod に出ないもの）', () => {
  it('next の compiled、bundle に入る devDependency、固定の項目を足す', () => {
    const r = mkdtempSync(join(tmpdir(), 'tpl-root-'));
    try {
      const w = (rel: string, text: string) => {
        const f = join(r, rel);
        mkdirSync(dirname(f), { recursive: true });
        writeFileSync(f, text);
      };
      w('node_modules/next/package.json', '{"version":"16.0.0"}');
      w('node_modules/next/dist/compiled/glob/LICENSE', 'glob license');
      w(
        'node_modules/next/dist/compiled/glob/package.json',
        '{"license":"ISC","author":"Isaac <i@izs.me>"}'
      );
      w('node_modules/next/dist/compiled/@babel/runtime/LICENSE', 'babel');
      w('node_modules/next/dist/compiled/nolicense/index.js', 'x');
      w(
        'node_modules/tailwindcss/package.json',
        '{"version":"4.0.0","license":"MIT"}'
      );
      w('node_modules/tailwindcss/LICENSE', 'tailwind license');
      w('node_modules/postcss/LICENSE', 'not bundled: must not appear');
      w(
        'lic/fixed.json',
        JSON.stringify({
          entries: [
            { name: 'core-js', version: '3.38.1', license: 'MIT' },
            { name: 'Inter (font)', license: 'OFL-1.1', file: 'inter.txt' },
          ],
        })
      );
      w('lic/inter.txt', 'OFL body');
      const entries = buildEntries({
        report: {},
        root: r,
        licensesDir: join(r, 'lic'),
      });
      const text = render(entries);
      expect(entries.map(e => e.name)).toEqual([
        'Inter (font)',
        'core-js',
        'next/dist/compiled/@babel/runtime',
        'next/dist/compiled/glob',
        'tailwindcss',
      ]);
      expect(text).toContain('next/dist/compiled/glob 16.0.0\nLicense: ISC');
      expect(text).toContain('[LICENSE]\ntailwind license');
      expect(text).toContain('[inter.txt]\nOFL body');
      expect(text).not.toContain('postcss');
      expect(text).not.toContain('nolicense');
      expect(text).not.toContain('i@izs.me');
    } finally {
      rmSync(r, { recursive: true, force: true });
    }
  });
});

describe('checkEntries', () => {
  const e = (hasFile: boolean) => ({
    files: hasFile ? [{ name: 'LICENSE', text: 'x' }] : [],
  });
  it('0 件は失敗', () => {
    expect(checkEntries([]).ok).toBe(false);
  });
  it('ファイルの無い項目が 20% を超えたら失敗、20% ちょうどまでは成功', () => {
    const mk = (missing: number, total: number) =>
      Array.from({ length: total }, (_, i) => e(i >= missing));
    expect(checkEntries(mk(2, 10)).ok).toBe(true);
    const over = checkEntries(mk(3, 10));
    expect(over.ok).toBe(false);
    expect(over.reason).toContain('3 of 10');
  });
});
