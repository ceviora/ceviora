// knip の報告（`--reporter json`）を、件ごとの識別子（種類・ファイル・名前）の集合にし、baseline と比べる。
// 件数ではなく識別子で比べるので、1 件を消して別の 1 件を足す入れ替えも新しい件として見つかる。
// Turn a knip JSON report into issue identities (kind, file, name) and compare them with the baseline.

/**
 * The keys of a knip issue that are not issue kinds. Every other key is counted, so a kind a newer knip adds is counted
 * too (a denylist, not an allowlist: CRO-2).
 */
const NOT_KINDS = new Set(['file', 'owners']);

/**
 * The kinds whose `namespace` is only the name of an `import * as x` (an export is unique in its file, so it is dropped).
 * Every other kind keeps it: `A.Red` and `B.Red` of two enums, or `react` of two pnpm catalogs, are two issues (CRO-3,
 * CRO-6).
 */
const EXPORT_KINDS = new Set(['exports', 'types', 'nsExports', 'nsTypes']);

const nameOf = (item, member) =>
  item && typeof item === 'object'
    ? member && item.namespace
      ? `${item.namespace}.${item.name}`
      : String(item.name)
    : String(item);

const names = (value, member = false) => {
  if (Array.isArray(value))
    return value.flatMap(item =>
      Array.isArray(item)
        ? // A group of duplicate exports: the order of the names in the file does not matter (CRO-3)
          [
            item
              .map(i => nameOf(i, member))
              .sort()
              .join('|'),
          ]
        : [nameOf(item, member)]
    );
  if (value && typeof value === 'object')
    return Object.entries(value).flatMap(([parent, inner]) =>
      names(inner, member).map(name => `${parent}.${name}`)
    );
  return [];
};

/** The sorted identities `<kind>\t<file>\t<name>` of a knip JSON report. A report without an `issues` list throws. */
export function identities(report) {
  if (!Array.isArray(report?.issues))
    throw new Error('deadcode: the knip report has no issues list');
  const out = new Set();
  for (const issue of report.issues) {
    for (const [kind, value] of Object.entries(issue))
      if (!NOT_KINDS.has(kind))
        for (const name of names(value, !EXPORT_KINDS.has(kind)))
          out.add(`${kind}\t${issue.file}\t${name}`);
  }
  return [...out].sort();
}

/** What is new against the baseline (fails the gate) and what the baseline lists but is gone (the baseline shrinks). */
export function compare(current, baseline) {
  const known = new Set(baseline);
  const now = new Set(current);
  return {
    added: current.filter(id => !known.has(id)),
    gone: baseline.filter(id => !now.has(id)),
  };
}

const BASELINE_NOTE =
  'knip issues that existed when the gate step was added (PR-K). Only shrink it: node scripts/check-deadcode.mjs --write after removing dead code.';

const shown = id => id.replaceAll('\t', '  ');

/**
 * One run of the ratchet, without I/O: the exit code, the lines for stdout and stderr, and the baseline to write (or
 * null). `--write` writes the current issues only when none is new; `--write --allow-growth` writes them anyway and
 * prints what grew (CRO-1, like scripts/typecheck-ratchet.mjs).
 */
export function run({ report, baseline, argv }) {
  const current = identities(report);
  const { added, gone } = compare(current, baseline);
  const out = [];
  const err = [];
  if (argv.includes('--write')) {
    if (added.length > 0 && !argv.includes('--allow-growth')) {
      for (const id of added) err.push(`new dead code: ${shown(id)}`);
      err.push(
        `deadcode: --write refused: ${added.length} new issue(s); remove them, or pass --allow-growth and list them in the PR`
      );
      return { code: 1, out, err, write: null };
    }
    for (const id of added) err.push(`baseline grows: ${shown(id)}`);
    out.push(`deadcode baseline: ${current.length} issue(s) written`);
    return {
      code: 0,
      out,
      err,
      write: { note: BASELINE_NOTE, issues: current },
    };
  }
  for (const id of added) err.push(`new dead code: ${shown(id)}`);
  for (const id of gone)
    err.push(
      `gone from the code, still in the baseline: ${shown(id)} — run node scripts/check-deadcode.mjs --write`
    );
  out.push(
    `deadcode: ${current.length} issue(s), baseline ${baseline.length}, new ${added.length}, gone ${gone.length}`
  );
  return {
    code: added.length > 0 || gone.length > 0 ? 1 : 0,
    out,
    err,
    write: null,
  };
}
