// Extract the raw SQL statements of one source file for `scripts/check-raw-sql.mjs`.
//
// Each `${expr}` becomes NULL, except a bare identifier that names an SQL fragment variable of the same file, which is
// inlined so that statements such as `WHERE a = ${id} ${unread} AND ${visible}` stay valid SQL (with NULL in place of
// a fragment they were a syntax error).
//
// The fragment map is per file and does not understand scope, so it is conservative: a name is inlined only when it is
// declared exactly once in the file and is never a function parameter. Otherwise it stays NULL, which keeps a mistake
// visible as an error instead of hiding it behind another fragment of the same name.
//
// Not checked against the schema (they stay NULL): fragments returned by functions (`visible = buildRule(...)`), the
// second branch of `cond ? Prisma.sql`A` : Prisma.sql`B``, fragments nested inside another fragment, and
// `Prisma.join` / `Prisma.raw` calls.

const IDENT = /^[A-Za-z_$][\w$]*$/;

/**
 * Read one tagged template starting at `start` (just after the opening backtick). Nested braces and template literals
 * inside `${...}` are skipped.
 */
export function readTemplate(src, start, fragments = new Map()) {
  let sql = '';
  let depth = 0;
  let expr = '';
  for (let i = start; i < src.length; i++) {
    const c = src[i];
    if (depth === 0 && c === '`') break;
    if (depth === 0 && c === '$' && src[i + 1] === '{') {
      depth = 1;
      expr = '';
      i++;
      continue;
    }
    if (depth > 0) {
      if (c === '{') depth++;
      if (c === '}') depth--;
      if (depth === 0) {
        const name = expr.trim();
        sql += fragments.has(name) ? ` ${fragments.get(name)} ` : 'NULL';
      } else {
        expr += c;
      }
      continue;
    }
    sql += c;
  }
  return sql;
}

const escapeRe = s => s.replace(/[$]/g, '\\$');

/** How many times `name` is declared with const / let / var in `src`. */
function declarations(src, name) {
  return (
    src.match(
      new RegExp(`\\b(?:const|let|var)\\s+${escapeRe(name)}\\b`, 'g')
    ) ?? []
  ).length;
}

const OPEN = { '(': ')', '{': '}', '[': ']', '<': '>' };

/** Index of the bracket that closes `src[open]`, or -1. Strings and template literals are not special-cased. */
function closing(src, open) {
  const stack = [OPEN[src[open]]];
  for (let i = open + 1; i < src.length && i < open + 4000; i++) {
    const c = src[i];
    if (c === stack[stack.length - 1]) {
      stack.pop();
      if (stack.length === 0) return i;
    } else if (c in OPEN && c !== '<') {
      stack.push(OPEN[c]);
    }
  }
  return -1;
}

/** The top-level parts of a parameter list (split on commas at depth 0). */
function topLevelParts(list) {
  const parts = [];
  let depth = 0;
  let current = '';
  for (const c of list) {
    if ('({['.includes(c)) depth++;
    if (')}]'.includes(c)) depth--;
    if (c === ',' && depth === 0) {
      parts.push(current);
      current = '';
    } else current += c;
  }
  parts.push(current);
  return parts;
}

/** Names bound by a parameter list: `a`, `...a`, `a: T`, `a = 1`, and the keys of a destructured `{ a, b: c }`. */
function boundNames(list) {
  const names = [];
  for (const raw of topLevelParts(list)) {
    const part = raw.trim().replace(/^\.\.\./, '');
    if (part.startsWith('{') || part.startsWith('[')) {
      const end = closing(part, 0);
      const inner = end > 0 ? part.slice(1, end) : part.slice(1);
      for (const item of topLevelParts(inner)) {
        const m =
          /^\s*(?:\.\.\.)?([A-Za-z_$][\w$]*)\s*(?::\s*([A-Za-z_$][\w$]*))?/.exec(
            item
          );
        if (m) names.push(m[2] ?? m[1]);
      }
      continue;
    }
    const m = /^([A-Za-z_$][\w$]*)/.exec(part);
    if (m) names.push(m[1]);
  }
  return names;
}

/** Whether `name` is bound as a function parameter anywhere in `src` (`function f(a)`, `(a) =>`, `a =>`, `m(a) {`). */
function isParameter(src, name) {
  if (new RegExp(`(?:^|[^\\w$.])${escapeRe(name)}\\s*=>`).test(src))
    return true;
  for (let i = src.indexOf('('); i >= 0; i = src.indexOf('(', i + 1)) {
    const end = closing(src, i);
    if (end < 0) continue;
    // A parameter list is followed by `=>`, `{`, or a return type and then one of them.
    const after = src.slice(end + 1, end + 300);
    if (!/^\s*(?::[^;={]*?)?(?:=>|\{)/.test(after)) continue;
    if (boundNames(src.slice(i + 1, end)).includes(name)) return true;
  }
  return false;
}

/**
 * SQL fragments assigned to a variable: `const x = Prisma.sql\`...\``, `const x = cond ? Prisma.sql\`...\` : ...`
 * (the first `Prisma.sql` of the ternary), or `const x = Prisma.empty` (an empty string).
 */
export function fragmentsOf(src) {
  const fragments = new Map();
  const re = /\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;]+)?=\s*/g;
  let m;
  while ((m = re.exec(src))) {
    const name = m[1];
    const start = re.lastIndex;
    const rest = src.slice(start, start + 2000);
    const end = rest.search(/;[ \t]*(?:\/\/[^\n]*)?\n/);
    const init = end >= 0 ? rest.slice(0, end) : rest;
    let tagAt = -1;
    if (init.startsWith('Prisma.sql`')) tagAt = 0;
    else {
      const ternary = /^[^;`]*?\?\s*(?:Prisma\.empty\s*:\s*)?Prisma\.sql`/.exec(
        init
      );
      if (ternary) tagAt = ternary[0].length - 'Prisma.sql`'.length;
    }
    if (tagAt >= 0) {
      fragments.set(
        name,
        readTemplate(src, start + tagAt + 'Prisma.sql`'.length).trim()
      );
    } else if (/^Prisma\.empty\s*$/.test(init.trim())) {
      fragments.set(name, '');
    }
  }
  for (const name of [...fragments.keys()]) {
    if (
      !IDENT.test(name) ||
      declarations(src, name) !== 1 ||
      isParameter(src, name)
    ) {
      fragments.delete(name);
    }
  }
  return fragments;
}

/** The raw SQL statements of `src` (tagged templates), with fragment variables inlined. */
export function extractStatements(src) {
  const fragments = fragmentsOf(src);
  const re = /(\$queryRaw|\$executeRaw|Prisma\.sql)(?:<[^`]*?>)?`/g;
  const out = [];
  let m;
  while ((m = re.exec(src))) {
    out.push({
      line: src.slice(0, m.index).split('\n').length,
      sql: readTemplate(src, re.lastIndex, fragments)
        .trim()
        .replace(/;\s*$/, ''),
    });
  }
  return out;
}
