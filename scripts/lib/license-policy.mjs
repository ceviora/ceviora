// ライセンスの判定（I/O なし）。ここの許可リストと、確認済みの例外で判定する。
// Pure license policy: the allowlist below plus reviewed exceptions.

/** 許可リスト / The allowlist. */
export const ALLOWED = Object.freeze([
  'MIT',
  'Apache-2.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'ISC',
]);

/**
 * SPDX 式が許可リストだけで満たせるか。OR はどれか 1 つ、AND はすべてが許可されていれば満たす。
 * 括弧は 1 段まで（pnpm licenses の出力に現れる形）。読めない式は満たさないとみなす（fail-closed）。
 * 演算子（AND / OR）は大文字小文字を区別しない（pnpm の出力に `MIT and ISC` がある）。識別子は区別する
 * （`mit` は不可。SPDX は識別子を区別しないとするが、ここでは fail-closed に倒す）。WITH・`+`・LicenseRef- も不可。
 * Whether an SPDX expression is satisfiable with allowed licenses only. Unparseable → false.
 */
export function satisfies(expr, allowed = ALLOWED) {
  if (typeof expr !== 'string') return false;
  const s = expr
    .trim()
    .replace(/^\((.*)\)$/, '$1')
    .trim();
  if (!s) return false;
  if (/[()]/.test(s)) return false;
  const ors = s.split(/\s+OR\s+/i);
  return ors.some(alt =>
    alt.split(/\s+AND\s+/i).every(id => allowed.includes(id.trim()))
  );
}

/**
 * 例外の名前の照合。`"match": "prefix"` は、同じ配布元が platform ごとに分けたパッケージ（例: @img/sharp-libvips-*）
 * だけに使う。Exact by default; `prefix` only for per-platform packages of one upstream.
 */
function matches(exception, name, versions = []) {
  // versions があれば、すべての版がその中にあるときだけ照合する（SPDX でない表記や表記の無い依存は版を固定する）
  if (
    Array.isArray(exception.versions) &&
    !versions.every(v => exception.versions.includes(v))
  )
    return false;
  if (exception.match === 'prefix')
    return (
      typeof exception.name === 'string' &&
      exception.name.length > 0 &&
      name.startsWith(exception.name)
    );
  return exception.name === name;
}

/**
 * pnpm licenses list --json の結果を判定する。例外は name と license の組で照合する（ライセンスが変われば再確認）。
 * Evaluate `pnpm licenses list --json`. Exceptions match on name + license, so a license change needs a new review.
 * @param {Record<string, Array<{name: string, versions: string[]}>>} report
 * @param {Array<{name: string, license: string, match?: 'prefix'}>} exceptions
 */
export function evaluate(report, exceptions = []) {
  const violations = [];
  const used = new Set();
  for (const [license, pkgs] of Object.entries(report ?? {})) {
    if (satisfies(license)) continue;
    for (const p of pkgs ?? []) {
      const ex = exceptions.findIndex(
        e => matches(e, p.name, p.versions ?? []) && e.license === license
      );
      if (ex >= 0) {
        used.add(ex);
        continue;
      }
      violations.push({ name: p.name, versions: p.versions ?? [], license });
    }
  }
  const stale = exceptions.filter((_, i) => !used.has(i));
  return { violations, stale };
}
