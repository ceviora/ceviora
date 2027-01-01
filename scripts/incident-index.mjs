#!/usr/bin/env node
// Writes docs/incident-definitions.md and its Japanese version from cli/incidents/*.json: what each definition covers,
// whether its list of versions is marked incomplete, where it comes from and when those sources were read.
//   pnpm incidents:index           write both documents
//   pnpm incidents:index --check   exit 1 when a document differs from what the definitions give
// The table says nothing that a definition does not say: a source is named by the shape of its URL only.
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import prettier from 'prettier';
import { precautionsOf } from '../cli/lib/replay-card.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIR = 'cli/incidents';
export const DOCUMENTS = {
  en: 'docs/incident-definitions.md',
  ja: 'docs/incident-definitions.ja.md',
};
/** GitHub keeps the runs of a repository for 400 days at most. */
const RUN_DAYS = 400;
const DAY = 86_400_000;

const day = iso => iso.slice(0, 10);
const minute = iso => `${iso.slice(0, 10)} ${iso.slice(11, 16)}`;

/** Sites under the name of one person: the table says what they are, and the definition keeps the address. */
const MAINTAINER_SITES = new Set(['jaredwray.com']);
const ON_GITHUB = { issues: 'issue', pull: 'pull', discussions: 'discussion' };

/**
 * The kind of a source, from its URL alone. A host that is none of the known ones is named as it is. The kind says where
 * a page is, not who wrote it: an issue can be that of another project.
 */
export function sourceKind(url) {
  const { host, pathname } = new URL(url);
  if (host === 'osv.dev') return 'osv';
  if (host === 'registry.npmjs.org') return 'registry';
  const name = host.replace(/^www\./, '');
  if (MAINTAINER_SITES.has(name)) return 'maintainer';
  if (host !== 'github.com') return name;
  if (pathname === '/advisories' || pathname.startsWith('/advisories/'))
    return 'ghad';
  const [owner, repo, page, sub] = pathname.split('/').filter(Boolean);
  if (owner === undefined) return name;
  if (repo === undefined) return 'organization';
  if (page === 'security' && sub === 'advisories') return 'advisory';
  return Object.hasOwn(ON_GITHUB, page ?? '') ? ON_GITHUB[page] : 'repository';
}

/**
 * What the definition matches a run with, as `judgeAction` of replay-card.mjs does for an action: every tag and branch
 * (`mutableRefsAffected`), or only the ones it names in `refs`; with neither, only the commits it lists. Only a campaign on npm has a list of versions; a kind
 * that has none (a vendor) is not shown as if it had one.
 */
function versionsOf({ kind, match }) {
  if (kind === 'npm-campaign')
    return match.partial === true ? 'partial' : 'unmarked';
  if (kind !== 'action') return 'none';
  if (match.action.mutableRefsAffected === true) return 'allRefs';
  return (match.action.refs ?? []).length > 0 ? 'namedRefs' : 'commitsOnly';
}

/** @returns the definitions that ship, by id, and the template of a drill apart from them */
export function readDefinitions(root = ROOT) {
  const all = readdirSync(join(root, DIR))
    .filter(name => name.endsWith('.json'))
    .sort()
    .map(name => ({
      file: `${DIR}/${name}`,
      ...JSON.parse(readFileSync(join(root, DIR, name), 'utf8')),
    }));
  return {
    definitions: all.filter(d => !d.drill),
    templates: all.filter(d => d.drill),
  };
}

export function rowOf(definition) {
  const read = definition.sources.map(s => s.retrievedAt).sort();
  const kinds = new Map();
  for (const { url } of definition.sources) {
    const kind = sourceKind(url);
    kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
  }
  return {
    id: definition.id,
    file: definition.file,
    kind: definition.kind,
    start: definition.period.start,
    end: definition.period.end,
    runsUntil: new Date(Date.parse(definition.period.end) + RUN_DAYS * DAY)
      .toISOString()
      .slice(0, 10),
    partial: definition.match.partial === true,
    versions: versionsOf(definition),
    sources: [...kinds].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    advisories: (definition.advisories ?? []).length,
    readFirst: read[0],
    readLast: read.at(-1),
    unverified: (definition.unverified ?? []).length,
    // the abilities that the card marks as assumed
    precautions: precautionsOf({
      variants: definition.variants ?? {},
      unverified: definition.unverified ?? [],
    }).length,
  };
}

/** The numbers that the documents state. */
export function totalsOf(rows) {
  return {
    definitions: rows.length,
    of2026: rows.filter(row => row.start.startsWith('2026-')).length,
    partial: rows.filter(row => row.partial).length,
    readFirst: rows.map(row => row.readFirst).sort()[0],
    readLast: rows
      .map(row => row.readLast)
      .sort()
      .at(-1),
  };
}

const WORDS = {
  en: {
    first: 'English | [日本語](./incident-definitions.ja.md)',
    title: '# Incident definitions',
    intro: t => [
      `\`ceviora-replay\` ships ${t.definitions} incident definitions ([\`cli/incidents\`](../${DIR})): ${t.of2026} for compromises of 2026, and ${t.definitions - t.of2026} older. They are not every incident of that time. For ${t.partial} of them the list of versions may not be complete: a card made with such a definition is always incomplete (exit code 2), and no match does not mean that nothing was affected.`,
      `This table is made from the definitions (\`pnpm incidents:index\`), and \`pnpm incidents:index --check\` fails when the two differ. It shows the limits that each definition states for itself. It is no rating of the projects: a definition records an attack on a package, not a fault of its maintainers.`,
      `The sources were read between ${t.readFirst} and ${t.readLast}. What could not be verified is in \`unverified\` of each definition, and the first line says why a list of versions may be incomplete. If something is wrong, open an [issue](https://github.com/ceviora/ceviora/issues).`,
    ],
    columns: '## The definitions',
    head: [
      'Definition',
      'Kind',
      'Period (UTC)',
      'Runs kept until (at most)',
      'Versions',
      'Sources',
      'Sources read',
      'Not verified',
    ],
    kind: { 'npm-campaign': 'npm packages', action: 'GitHub Action' },
    to: ' to ',
    versions: {
      partial: 'may be incomplete',
      unmarked: 'not marked incomplete',
      allRefs: 'every tag and branch (an action)',
      namedRefs: 'the named tags or branches only (an action)',
      commitsOnly: 'the listed commits only (an action)',
      none: 'no list',
    },
    source: {
      osv: 'OSV',
      registry: 'npm registry',
      ghad: 'GitHub Advisory Database',
      advisory: 'GitHub repository advisory',
      issue: 'GitHub issue',
      pull: 'GitHub pull request',
      discussion: 'GitHub discussion',
      organization: 'GitHub organization',
      repository: 'GitHub repository',
      maintainer: 'site of a maintainer',
    },
    count: (name, n) => `${name} ${n}`,
    advisories: n => (n === 1 ? '1 advisory id' : `${n} advisory ids`),
    unverified: (n, precautions) =>
      precautions ? `${n} (${precautions} as a precaution)` : `${n}`,
    legend: '## How to read it',
    legendItems: [
      '**Period**: the time in which a run could have used the malicious version, with a margin. Runs in it are the ones to look at. Where a malicious version can still be installed, runs after the period count too: the steps of that definition say so (`--until`).',
      `**Runs kept until (at most)**: the end of the period plus ${RUN_DAYS} days. That is the longest that GitHub keeps the runs of a private repository; the default, and the most for a public one, is 90 days. After that date the history of the runs in the period, which \`ceviora-replay\` reads, is gone everywhere.`,
      '**Versions**: "may be incomplete" is `match.partial` of the definition. "Not marked incomplete" says only that this mark is absent: the list is what the sources gave, it is no promise that no version is missing, and `unverified` says what is known to have been left out, not always by name. A GitHub Action has no list of versions: a run in the period is matched by the tag or branch that it uses, either every one or only those that the definition names in `refs`, as the table says. A run pinned to a commit is matched only when the definition lists that commit (`maliciousShas`); any other pinned commit is reported as safe, which is no proof that it was safe where the definition lists no commit or not all of them. With "the named tags or branches only", a run on another tag or branch is not matched, and that does not say that it was safe. `unverified` says what is not known, such as other tags or the malicious commits.',
      '**Sources**: named by the address only: OSV, the npm registry, the GitHub Advisory Database, on GitHub the advisory of a repository, an issue, a pull request, a discussion, an organization or a repository (another page of it), the site of a maintainer, or the host. The name says where a page is, not who wrote it: an issue or an advisory can be that of another project hit by the same attack, and can hold the analysis of a third party. It does not say that the owner of a package made a statement; where none was found, `unverified` says so. The number of advisory ids is that of `advisories`.',
      '**Sources read**: the oldest `retrievedAt` of the sources, and the newest when it differs. No definition has a date of a later review.',
      '**Not verified**: the number of lines in `unverified`. "As a precaution" counts the abilities of the malicious code that the definition assumes without a source for this incident: the ones that the card marks as assumed.',
    ],
    template: files =>
      `Not in the table: ${files.map(f => `[\`${f.id}\`](../${f.file})`).join(', ')}, the template of a drill.`,
  },
  ja: {
    first: '[English](./incident-definitions.md) | 日本語',
    title: '# 事案の定義の一覧',
    intro: t => [
      `\`ceviora-replay\` に付属する事案の定義（[\`cli/incidents\`](../${DIR})）は ${t.definitions} 件です。内訳は 2026 年の事案が ${t.of2026} 件、それより前の事案が ${t.definitions - t.of2026} 件です。この期間の事案をすべて網羅しているわけではありません。付属する定義のうち ${t.partial} 件はバージョンの一覧が完全ではない可能性があります。その定義で作成したカードは必ず未完了（終了コード 2）になり、該当が 0 件でも影響がなかったとは言えません。`,
      `この表は定義から自動で作成しています（\`pnpm incidents:index\`）。定義と食い違うと \`pnpm incidents:index --check\` が失敗します。表には各定義に明記された定義自体の限界をまとめています。プロジェクトの評価ではありません。定義はパッケージが受けた攻撃の記録であり、開発元の過失を示すものではありません。`,
      `出典の閲覧日は ${t.readFirst} から ${t.readLast} までです。検証できなかった項目は各定義の \`unverified\` に英語で記載しています。バージョンの一覧が完全ではない可能性がある定義では、1 行目がその理由です。誤りがあれば [Issue](https://github.com/ceviora/ceviora/issues) でお知らせください。`,
    ],
    columns: '## 定義',
    head: [
      '定義',
      '種別',
      '期間（UTC）',
      '実行履歴の保持期限（最長）',
      'バージョンの一覧',
      '出典',
      '出典の閲覧日',
      '未検証の項目',
    ],
    kind: { 'npm-campaign': 'npm パッケージ', action: 'GitHub Action' },
    to: ' から ',
    versions: {
      partial: '不完全な可能性あり',
      unmarked: '不完全の印なし',
      allRefs: 'すべてのタグとブランチ（Action）',
      namedRefs: '記載したタグやブランチだけ（Action）',
      commitsOnly: '記載したコミットだけ（Action）',
      none: '一覧なし',
    },
    source: {
      osv: 'OSV',
      registry: 'npm registry',
      ghad: 'GitHub Advisory Database',
      advisory: 'GitHub のリポジトリアドバイザリ',
      issue: 'GitHub の Issue',
      pull: 'GitHub のプルリクエスト',
      discussion: 'GitHub の Discussion',
      organization: 'GitHub の organization',
      repository: 'GitHub のリポジトリ',
      maintainer: 'メンテナーのサイト',
    },
    count: (name, n) => `${name} ${n} 件`,
    advisories: n => `アドバイザリ ID ${n} 件`,
    unverified: (n, precautions) =>
      precautions ? `${n} 件（うち予防的な想定 ${precautions} 件）` : `${n} 件`,
    legend: '## 表の読み方',
    legendItems: [
      '**期間**: 悪意のあるバージョンが実行で使われた可能性のある期間です。余裕を持たせて設定しています。この期間の実行を調査してください。悪意のあるバージョンをインストールできる状態が続いている事案では、期間より後の実行も調査の対象です。該当する定義の手順にその旨を記載しています（`--until`）。',
      `**実行履歴の保持期限（最長）**: 期間の終わりに ${RUN_DAYS} 日を加えた日です。${RUN_DAYS} 日は GitHub が非公開リポジトリの実行履歴を保持する最長の日数です。既定は 90 日で、公開リポジトリでは 90 日が上限です。保持期限を過ぎると期間内の実行の履歴はどのリポジトリにも残っていません。\`ceviora-replay\` が読み取るのはこの履歴です。`,
      '**バージョンの一覧**: 「不完全な可能性あり」は定義の `match.partial` が `true` であることを示します。「不完全の印なし」はこの印が付いていないことだけを示します。一覧は出典から得られた範囲の内容で、漏れが無いことを保証するものではありません。除外したことが分かっているものは `unverified` に記載していますが、個別の名前を挙げていない場合もあります。GitHub Action の定義にはバージョンの一覧がありません。期間内の実行は、使っているタグやブランチで照合します。対象がすべてのタグとブランチか、定義の `refs` に記載した名前だけかは表に示しています。コミットに固定した実行が該当するのは、そのコミットが定義の `maliciousShas` にある場合だけです。ほかのコミットに固定した実行は safe と表示されますが、定義にコミットの記載が無い場合や記載がすべてではない場合は、安全だったという意味ではありません。「記載したタグやブランチだけ（Action）」の定義では、ほかのタグやブランチを使った実行は照合されません。照合されなかった実行が安全だったという意味ではありません。ほかのタグや悪意のあるコミットなど、分かっていない点は `unverified` に記載しています。',
      '**出典**: URL だけで分類した名前です。分類は OSV・npm registry・GitHub Advisory Database・メンテナーのサイトと、GitHub 上のリポジトリアドバイザリ・Issue・プルリクエスト・Discussion・organization・リポジトリ（そのほかのページ）です。どれにも当てはまらない出典はホスト名で示します。名前から分かるのはページの場所だけで、誰が書いたかは分かりません。Issue やアドバイザリには、同じ攻撃を受けた別のプロジェクトのものや第三者の分析を含むものもあります。パッケージの開発元による公表の有無も、この名前からは判断できません。公表が見つからなかった場合は `unverified` にその旨を記載しています。アドバイザリ ID の件数は `advisories` の件数です。',
      '**出典の閲覧日**: 出典の `retrievedAt` のうち最も古い日です。最も新しい日が異なる場合はその日も示します。後日見直した日付はどの定義にも記録していません。',
      '**未検証の項目**: `unverified` の行数です。「予防的な想定」は、悪意のあるコードが持つと定義で仮定した機能の数です。仮定した機能には、この事案についての出典がありません。カードに「assumed as a precaution」と表示される機能と同じです。',
    ],
    template: files =>
      `表に含めていない定義: ${files.map(f => `[\`${f.id}\`](../${f.file})`).join('、')}（訓練用のテンプレート）。`,
  },
};

const cell = text => String(text).replaceAll('|', '\\|');

/** @returns the document in one language, before it is formatted */
export function render(lang, { definitions, templates }) {
  const w = WORDS[lang];
  const rows = definitions.map(rowOf);
  const line = row =>
    `| ${[
      `[\`${row.id}\`](../${row.file})`,
      w.kind[row.kind] ?? row.kind,
      `\`${minute(row.start)}\`${w.to}\`${minute(row.end)}\``,
      `\`${row.runsUntil}\``,
      w.versions[row.versions],
      [
        ...row.sources.map(([kind, n]) => w.count(w.source[kind] ?? kind, n)),
        ...(row.advisories ? [w.advisories(row.advisories)] : []),
      ].join(lang === 'ja' ? '、' : ', '),
      row.readFirst === row.readLast
        ? `\`${day(row.readFirst)}\``
        : `\`${day(row.readFirst)}\`${w.to}\`${day(row.readLast)}\``,
      w.unverified(row.unverified, row.precautions),
    ]
      .map(cell)
      .join(' | ')} |`;
  return [
    w.first,
    '',
    w.title,
    '',
    ...w.intro(totalsOf(rows)).flatMap(p => [p, '']),
    w.columns,
    '',
    `| ${w.head.join(' | ')} |`,
    `| ${w.head.map(() => '---').join(' | ')} |`,
    ...rows.map(line),
    '',
    w.template(templates),
    '',
    w.legend,
    '',
    ...w.legendItems.map(item => `- ${item}`),
    '',
  ].join('\n');
}

/** @returns the documents as they are written: path to text */
export async function build(root = ROOT) {
  const data = readDefinitions(root);
  const out = {};
  for (const [lang, file] of Object.entries(DOCUMENTS)) {
    const options = await prettier.resolveConfig(join(root, file));
    out[file] = await prettier.format(render(lang, data), {
      ...options,
      filepath: join(root, file),
    });
  }
  return out;
}

/** @returns the documents that are not what the definitions give (a missing one too) */
export async function differing(root = ROOT) {
  const out = [];
  for (const [file, text] of Object.entries(await build(root))) {
    let now = null;
    try {
      now = readFileSync(join(root, file), 'utf8');
    } catch {
      // not written yet
    }
    if (now !== text) out.push(file);
  }
  return out;
}

/** @returns the exit code: 0 written or the same, 1 a document differs, 2 wrong usage (nothing is written) */
export async function run(args, root = ROOT, log = console.error) {
  if (args.some(arg => arg !== '--check') || args.length > 1) {
    log('usage: incident-index.mjs [--check]');
    return 2;
  }
  if (args.length === 0) {
    for (const [file, text] of Object.entries(await build(root)))
      writeFileSync(join(root, file), text);
    return 0;
  }
  const files = await differing(root);
  for (const file of files)
    log(
      `incident-index: ${file} is not what the definitions give: run pnpm incidents:index`
    );
  return files.length ? 1 : 0;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  process.exit(await run(process.argv.slice(2)));
