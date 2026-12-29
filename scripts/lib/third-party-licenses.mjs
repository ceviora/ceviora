// ブラウザ・サーバーに配る OSS のライセンス表示（LICENSE / NOTICE の本文）を 1 つのテキストにまとめる。
// 入力は `pnpm licenses list --prod --json`（scripts/check-licenses.mjs と同じ列挙）に、--prod の一覧に出ないが
// bundle に入るもの（next の compiled、bundle に入る devDependency、固定の項目）を足したもの。出力は決定的（時刻なし）。
// Collect license texts into one deterministic text: production dependencies plus what is bundled but not listed.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import semver from 'semver';

// LICENSE / LICENSE.md / LICENSE-MIT / LICENSE-MIT.txt / NOTICE など。license-checker.js のようなコードは拾わない
const LICENSE_FILE =
  /^(LICEN[CS]E|COPYING|NOTICE)([-._][^.]*)?(\.(md|markdown|txt|rst))?$/i;
const RULE = '='.repeat(80);
const THIN = '-'.repeat(80);

/** 許可しない作りの割合: ライセンスのファイルが無い項目がこれを超えたら生成を失敗にする。 */
export const MAX_MISSING_RATIO = 0.2;

/** 二重ライセンスの依存で、私たちが選んだ方（LCC 2026-11-13）。 */
export const USED_UNDER = Object.freeze({
  dompurify: 'Apache-2.0',
  jszip: 'MIT',
});

/** --prod の一覧に出ないが、bundle に入る devDependency（許可リスト）。 */
export const BUNDLED_DEV_DEPENDENCIES = Object.freeze(['tailwindcss']);

function byCode(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** 版の比較。semver として読めれば数値で、読めなければ文字で。 */
export function compareVersions(a, b) {
  if (semver.valid(a) && semver.valid(b)) return semver.compare(a, b);
  return byCode(a, b);
}

/** 作者の表記から、メールアドレスと URL を外して名前だけにする。 */
export function authorName(author) {
  if (typeof author !== 'string') return undefined;
  const name = author
    .replace(/<[^>]*>/g, ' ')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/\S+@\S+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return name || undefined;
}

/** パッケージのディレクトリ直下のライセンス系ファイル（名前順）。読めなければ空。 */
export function readLicenseFiles(dir) {
  let names;
  try {
    names = readdirSync(dir, { withFileTypes: true })
      .filter(
        e => (e.isFile() || e.isSymbolicLink()) && LICENSE_FILE.test(e.name)
      )
      .map(e => e.name)
      .sort(byCode);
  } catch {
    return [];
  }
  const files = [];
  for (const name of names) {
    try {
      files.push({
        name,
        text: readFileSync(join(dir, name), 'utf8')
          .replace(/\r\n?/g, '\n')
          .trim(),
      });
    } catch {
      // ディレクトリへのリンクなど。読めないものは飛ばす
    }
  }
  return files;
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

/** SPDX 式に出てくる識別子（AND / OR / WITH と括弧を除く）。 */
export function spdxIds(expr) {
  return [
    ...new Set(
      String(expr ?? '')
        .split(/[\s()]+/)
        .filter(t => t && !/^(AND|OR|WITH)$/i.test(t))
    ),
  ];
}

/**
 * pnpm licenses list --json の結果を、(名前, 版) ごとの行にする。paths は versions と同じ順。
 * @param {Record<string, Array<{name: string, versions: string[], paths?: string[], author?: string, homepage?: string}>>} report
 */
export function collectProduction(report) {
  const entries = [];
  for (const [license, pkgs] of Object.entries(report ?? {})) {
    for (const p of pkgs ?? []) {
      (p.versions ?? []).forEach((version, i) => {
        entries.push({
          kind: 'production',
          name: p.name,
          version,
          license,
          usedUnder: USED_UNDER[p.name],
          author: authorName(p.author),
          homepage: p.homepage,
          files: p.paths?.[i] ? readLicenseFiles(p.paths[i]) : [],
        });
      });
    }
  }
  return entries;
}

/** next/dist/compiled/<dir>（と @scope/<dir>）の LICENSE。bundle に入るが、--prod の一覧には出ない。 */
export function collectNextCompiled(root) {
  const nextDir = join(root, 'node_modules', 'next');
  const compiled = join(nextDir, 'dist', 'compiled');
  const nextVersion = readJson(join(nextDir, 'package.json')).version ?? '';
  const dirs = [];
  let names = [];
  try {
    names = readdirSync(compiled, { withFileTypes: true })
      .filter(e => e.isDirectory())
      .map(e => e.name);
  } catch {
    return [];
  }
  for (const name of names) {
    if (name.startsWith('@')) {
      for (const sub of readdirSync(join(compiled, name), {
        withFileTypes: true,
      }))
        if (sub.isDirectory()) dirs.push(`${name}/${sub.name}`);
    } else dirs.push(name);
  }
  const entries = [];
  for (const rel of dirs) {
    const dir = join(compiled, rel);
    const files = readLicenseFiles(dir);
    if (files.length === 0) continue;
    const pkg = readJson(join(dir, 'package.json'));
    entries.push({
      kind: 'next-compiled',
      name: `next/dist/compiled/${rel}`,
      version: pkg.version ?? nextVersion,
      license: typeof pkg.license === 'string' ? pkg.license : 'see text',
      author: authorName(typeof pkg.author === 'string' ? pkg.author : ''),
      note: `Bundled in next@${nextVersion}`,
      files,
    });
  }
  return entries;
}

/** bundle に入る devDependency（許可リスト）。 */
export function collectBundledDev(root, names = BUNDLED_DEV_DEPENDENCIES) {
  const entries = [];
  for (const name of names) {
    const dir = join(root, 'node_modules', name);
    if (!existsSync(dir)) continue;
    const pkg = readJson(join(dir, 'package.json'));
    entries.push({
      kind: 'bundled-dev',
      name,
      version: pkg.version ?? '',
      license: typeof pkg.license === 'string' ? pkg.license : 'see text',
      author: authorName(typeof pkg.author === 'string' ? pkg.author : ''),
      homepage: typeof pkg.homepage === 'string' ? pkg.homepage : undefined,
      files: readLicenseFiles(dir),
    });
  }
  return entries;
}

/**
 * 固定の項目（scripts/licenses/fixed.json）。npm のパッケージとして入らないもの（polyfill、フォント）。
 * `file` があれば scripts/licenses/<file> の本文を使う。
 */
export function collectFixed(licensesDir) {
  const list = readJson(join(licensesDir, 'fixed.json')).entries ?? [];
  return list.map(e => {
    const body = e.file ? join(licensesDir, e.file) : undefined;
    return {
      kind: 'fixed',
      name: e.name,
      version: e.version ?? '',
      license: e.license,
      homepage: e.homepage,
      note: e.note,
      files:
        body && existsSync(body)
          ? [{ name: e.file, text: readFileSync(body, 'utf8').trim() }]
          : [],
    };
  });
}

export function sortEntries(entries) {
  return [...entries].sort(
    (a, b) =>
      byCode(a.name, b.name) ||
      compareVersions(a.version, b.version) ||
      byCode(a.license, b.license)
  );
}

/** 標準の本文（scripts/licenses/spdx/<ID>.txt）。無ければ undefined。 */
export function readStandardText(licensesDir, id) {
  if (!/^[A-Za-z0-9.+-]+$/.test(id)) return undefined;
  const file = join(licensesDir, 'spdx', `${id}.txt`);
  try {
    return readFileSync(file, 'utf8').replace(/\r\n?/g, '\n').trim();
  } catch {
    return undefined;
  }
}

/**
 * 全体を組み立てる。
 * @param {{report: object, root: string, licensesDir: string}} input
 */
export function buildEntries({ report, root, licensesDir }) {
  return sortEntries([
    ...collectProduction(report),
    ...collectNextCompiled(root),
    ...collectBundledDev(root),
    ...collectFixed(licensesDir),
  ]);
}

/** 生成を止めるべきか。0 件、またはライセンスのファイルが無い項目が多すぎる。 */
export function checkEntries(entries, maxMissingRatio = MAX_MISSING_RATIO) {
  if (entries.length === 0) return { ok: false, reason: 'no packages found' };
  const missing = entries.filter(e => e.files.length === 0).length;
  if (missing / entries.length > maxMissingRatio)
    return {
      ok: false,
      reason: `${missing} of ${entries.length} entries have no license file (limit ${Math.round(maxMissingRatio * 100)}%)`,
    };
  return { ok: true, missing };
}

/** ファイルの無い項目が使う標準の本文の識別子（使った方だけ。式なら全部）。 */
function standardIdsOf(e) {
  return e.files.length === 0 ? spdxIds(e.usedUnder ?? e.license) : [];
}

export function render(entries, { licensesDir } = {}) {
  const appendix = new Map();
  const standard = id => {
    if (!appendix.has(id))
      appendix.set(
        id,
        licensesDir ? readStandardText(licensesDir, id) : undefined
      );
    return appendix.get(id);
  };
  const counts = {};
  for (const e of entries) counts[e.kind] = (counts[e.kind] ?? 0) + 1;

  const out = [
    'Third-party licenses',
    '',
    `This product includes the following open source packages (${entries.length} entries: ${counts.production ?? 0} production dependencies, ${counts['next-compiled'] ?? 0} bundled with next, ${(counts['bundled-dev'] ?? 0) + (counts.fixed ?? 0)} other bundled items).`,
    'Generated at build time (pnpm licenses list --prod, plus what is bundled but not listed).',
    'Where a package ships no license file, the standard license text is referenced instead (see the appendix); no copyright line is made up.',
    '',
  ];
  for (const e of entries) {
    out.push(RULE, `${e.name} ${e.version}`.trimEnd(), `License: ${e.license}`);
    if (e.usedUnder) out.push(`Used under: ${e.usedUnder}`);
    if (e.author) out.push(`Author: ${e.author}`);
    if (e.homepage) out.push(`Homepage: ${e.homepage}`);
    if (e.note) out.push(`Note: ${e.note}`);
    out.push(THIN);
    if (e.files.length === 0) {
      const ids = standardIdsOf(e);
      out.push(
        '(no license file in the package)',
        ...ids.map(id =>
          standard(id) !== undefined
            ? `Standard text: see Appendix ${id}`
            : `Standard text: https://spdx.org/licenses/${id}.html`
        )
      );
    }
    e.files.forEach((f, i) => {
      if (i > 0) out.push('');
      out.push(`[${f.name}]`, f.text);
    });
    out.push('');
  }
  const used = [...appendix].filter(([, text]) => text !== undefined);
  if (used.length > 0) {
    out.push(
      RULE,
      'Appendix: standard license texts',
      'These are the SPDX standard texts. Placeholders such as <year> and <copyright holders> belong to the standard text; they are not a copyright notice of any package.',
      ''
    );
    for (const [id, text] of used.sort((a, b) => byCode(a[0], b[0])))
      out.push(THIN, `Appendix ${id}`, THIN, text, '');
  }
  return out.join('\n');
}

/** 付録に入った識別子の数（報告用）。 */
export function appendixCount(entries, licensesDir) {
  const ids = new Set(entries.flatMap(standardIdsOf));
  return [...ids].filter(id => readStandardText(licensesDir, id) !== undefined)
    .length;
}
