// The lexical layer of the workflow rules: how the commands of a `run` script are split and how what stands in front of
// a command (shell keywords, groups, `FOO=bar`, wrappers) is taken off. Moved as is from workflow-rules.mjs (no verdict
// changes); workflow-rules.mjs imports it and re-exports `commandsOf`.

// the package managers whose installs the rule reads (workflow-rules.mjs keeps one judge for each, in `INSTALL_JUDGES`)
export const INSTALL_MANAGERS = ['npm', 'yarn', 'pnpm'];

/**
 * A script with its line continuations removed, as bash reads it (a backslash and newline go even inside a word); a newline
 * after an escaped backslash (`a\\` and a newline) ends the line.
 */
export const joinContinuations = run =>
  run.replace(/(?<!\\)((?:\\\\)*)\\\r?\n/g, '$1');

/**
 * The commands of a `run` script as text: continuations removed as bash removes them (`f\` and a newline and `alse` is
 * `false`), comment lines dropped, split at && || ; | (not the `|` of the redirection `>|`; after an escaped `>`, as in
 * `\>|`, it is a pipe)
 */
export function commandParts(run) {
  const parts = [];
  for (const line of joinContinuations(run).split(/\r?\n/)) {
    if (/^\s*#/.test(line)) continue;
    for (const part of line.split(/&&|\|\||;|(?<!(?<!\\)(?:\\\\)*>)\|/))
      parts.push(part);
  }
  return parts;
}

// what may stand in front of a command and is taken off by `commandsOf`: shell keywords and groups, `FOO=bar`, and the
// wrappers below with their options (an option that takes a value takes the rest of its word, or the next word when that is
// empty, as getopt reads `-uroot` and `-u root`)
const SHELL_PREFIX = new Set([
  'then',
  'else',
  'do',
  'if',
  'elif',
  'while',
  'until',
  '!',
  '{',
  '(',
]);
// the option letters of `env` and `exec` that take a value: shared by `WRAPPERS` and `CLEARS_ENV`
export const ENV_VALUE_LETTERS = 'uCS';
export const EXEC_VALUE_LETTERS = 'a';
export const WRAPPERS = {
  sudo: /^-[^-CDghprRtTUu]*[CDghprRtTUu]$|^--(?:user|group|host|prompt|chdir|chroot|close-from|role|type|other-user|command-timeout)$/,
  doas: /^-[^-Cu]*[Cu]$/,
  env: new RegExp(
    `^-[^-${ENV_VALUE_LETTERS}]*[${ENV_VALUE_LETTERS}]$|^--(?:unset|chdir|split-string)$`
  ),
  time: /^-[^-fo]*[fo]$|^--(?:format|output)$/,
  exec: new RegExp(`^-[^-${EXEC_VALUE_LETTERS}]*[${EXEC_VALUE_LETTERS}]$`),
  nice: /^-[^-n]*n$|^--adjustment$/,
  nohup: /(?!)/,
  // `corepack yarn install` runs the yarn that corepack keeps (`corepack enable yarn` names it and runs nothing)
  corepack: /(?!)/,
  // `timeout` takes a duration after its options
  timeout: /^-[^-ks]*[ks]$|^--(?:kill-after|signal)$/,
};
// a first word that only names or prints a command, or installs packages of another kind, runs no package manager
// (`command -v`, `echo npm ci`, `choco install yarn -y`)
const NOT_RUNNING = new Set([
  'echo',
  'printf',
  'which',
  'type',
  'hash',
  'whereis',
  'grep',
  'egrep',
  'fgrep',
  'test',
  '[',
  '[[',
  ':',
  'true',
  'false',
  'apt',
  'apt-get',
  'apk',
  'brew',
  'choco',
  'dnf',
  'yum',
  'pip',
  'pip3',
  'snap',
  'winget',
  'scoop',
]);
const PACKAGE_MANAGER = new RegExp(
  `^(["']?)(${INSTALL_MANAGERS.join('|')})\\1$`
);
const unquote = t => t.replace(/^(["'])(.*)\1$/, '$2');

/** How many words a wrapper at `at` takes with its options (and the duration of `timeout`). */
function wrapperLength(tokens, at) {
  const name = tokens[at];
  const takesValue = WRAPPERS[name];
  let end = at + 1;
  while (tokens[end]?.startsWith('-') && tokens[end] !== '-') {
    end += takesValue.test(tokens[end]) ? 2 : 1;
    if (tokens[end - 1] === '--') break;
  }
  if (tokens[end] === '-') end++;
  if (name === 'timeout' && end < tokens.length) end++;
  return Math.min(end, tokens.length) - at;
}
/** How many words the prefix at `at` takes: 0 when the word is not one, Infinity when the command runs nothing (`command -v`). */
function prefixLength(tokens, at) {
  const t = tokens[at];
  if (SHELL_PREFIX.has(t) || /^[A-Za-z_]\w*=/.test(t)) return 1;
  if (t === 'command')
    return /^-[^-]*[vV]/.test(tokens[at + 1] ?? '') ? Infinity : 1;
  return Object.hasOwn(WRAPPERS, t) ? wrapperLength(tokens, at) : 0;
}
// `(cd web` / `{npm`: a group opened in front of a word (not the arithmetic `((`)
const openedGroup = t =>
  /^[({]./.test(t) && !t.startsWith('((') ? t.replace(/^[({]+/, '') : t;

/**
 * What stands in front of the command (keywords, groups, `FOO=bar` and wrappers with their options): the words with the
 * groups opened in front of them taken off, and where the command starts (`null` when it runs nothing: `command -v`).
 */
function stripPrefixes(input) {
  const tokens = [...input];
  let at = 0;
  while (at < tokens.length) {
    tokens[at] = openedGroup(tokens[at]);
    const length = prefixLength(tokens, at);
    if (length === 0) break;
    if (length === Infinity) return null;
    at += length;
  }
  return { tokens, at };
}

/**
 * Where the package manager of a command that `stripPrefixes` does not read starts (`xargs npm ci`, `stdbuf -oL npm ci`,
 * `NODE_OPTIONS="--a --b" npm ci`): the first word at or after `from` that is `npm` / `pnpm` / `yarn` outside quotes (counted
 * from the start of the command) and is followed by a word that is not a flag, or -1. A package manager that only flags
 * follow is the argument of another command (`brew install yarn --force`); a first word that only names or prints a command
 * or installs packages of another kind (`NOT_RUNNING`) runs none, and the words of a block `{ … }` opened in the command
 * whose first word is such are passed over.
 */
function managerAt(tokens, from) {
  if (NOT_RUNNING.has(tokens[from])) return -1;
  const lastWord = tokens.findLastIndex(w => !w.startsWith('-'));
  let quote = null;
  let skipped = 0; // the depth of a block whose first word runs no package manager: its words are passed over
  for (let i = 0; i < lastWord; i++) {
    const t = tokens[i];
    if (i >= from && quote === null) {
      if (skipped > 0) skipped += blockStep(t);
      else if (PACKAGE_MANAGER.test(t)) return i;
      // a block opened inside the command (pwsh `if ($IsMacOS) { brew install yarn }`) runs its own first word; a block
      // after it is read (`if ($x) { echo hi } else { npm ci }`)
      else if (t === '{' && NOT_RUNNING.has(tokens[i + 1])) skipped = 1;
    }
    quote = quoteAfter(quote, t);
  }
  return -1;
}
// how a word moves the depth of the blocks `{ … }`: a word `{` opens one, a word that ends in `}` closes one
const blockStep = t => {
  if (t === '{') return 1;
  return t.endsWith('}') ? -1 : 0;
};
// the quote open after the character `c`, given the one open before it (`null`: none)
const nextQuote = (quote, c) => {
  if (quote !== null) return c === quote ? null : quote;
  return c === '"' || c === "'" ? c : null;
};
/** The quote that is open after `text`, given the one open before it; `\\` escapes outside single quotes only. */
export const quoteAfter = (quote, text) => bareParens(text, quote).open;

/**
 * Where the `(` and `)` of a word are bare (outside quotes and not after a `\`), given the quote open before it, and the
 * quote open after it.
 */
function bareParens(t, quote) {
  const bare = new Array(t.length).fill(false);
  let open = quote;
  for (let i = 0; i < t.length; i++) {
    if (t[i] === '\\' && open !== "'") i++;
    else if (open === null && (t[i] === '(' || t[i] === ')')) bare[i] = true;
    else open = nextQuote(open, t[i]);
  }
  return { bare, open };
}

/**
 * The words of a command without the `)` that closes a group around it (`(cd web && npm ci)`): only a bare `(` / `)`
 * counts (`$(npm pack ':)' --ignore-scripts)` keeps its last `)`; quotes are read from the start of the command), a `(`
 * that `stripPrefixes` took off in front (`( npm ci)`) opens no group inside the command, and a `)` is taken off only from
 * the word `from` on. A bare `)` at the end of a word that closes a `(` opened earlier in the command stays
 * (`$(npm pack --ignore-scripts)` is another command's word), and a word that is only such `)` becomes empty (the words
 * keep their places). Each character is read once (linear).
 */
function closeGroups(tokens, from) {
  let depth = 0;
  let quote = null;
  return tokens.map((t, at) => {
    const { bare, open } = bareParens(t, quote);
    quote = open;
    // a group that `stripPrefixes` took off in front; a `$(` in the value of a prefix (`PM=$(command -v pnpm)`) counts
    if (at < from && t === '(') return t;
    const end = at < from ? t.length : closingStart(t, bare);
    for (let i = 0; i < end; i++) {
      if (bare[i]) depth += t[i] === '(' ? 1 : -Math.min(depth, 1);
    }
    const kept = Math.min(t.length - end, depth);
    depth -= kept;
    return t.slice(0, end + kept);
  });
}
// where the run of bare `)` at the end of a word starts
function closingStart(t, bare) {
  let end = t.length;
  while (end > 0 && bare[end - 1] && t[end - 1] === ')') end--;
  return end;
}

/**
 * The first thing of each command in a `run` script (`commandParts`), split into words: what stands in front of it is taken
 * off (`then`, `(`, `{`, `FOO=bar`, `sudo -u x`, `env -u NAME`, `time`, `exec`, `command`); a command whose first word is
 * none of those but that holds a package manager outside quotes is read from there (it may run it). For a package manager's
 * command, a quoted manager is read as itself, and the `)` that closes a group around it and a lone `}` are not words.
 */
export function commandsOf(run) {
  const out = [];
  for (const part of commandParts(run)) {
    const command = commandWords(part.trim().split(/\s+/).filter(Boolean));
    if (command === null) continue;
    const { words, manager } = command;
    if (manager) words[0] = unquote(words[0]);
    out.push(words);
  }
  return out;
}

/**
 * The words of one command as every reading builds them (`commandsOf`, `commandOfWords`): what stands in front taken off,
 * the `)` that closes a group around it dropped, read from a package manager the first word hides, and for a package
 * manager's command no lone `}`. Null when no word is left. `manager`: the first word is a package manager. Frozen with
 * `commandsOf`, whose output it is: a reading that needs to build the words another way has a function of its own.
 */
function commandWords(input) {
  const stripped = stripPrefixes(input);
  if (stripped === null) return null;
  const all = closeGroups(stripped.tokens, stripped.at);
  let start = stripped.at;
  if (!PACKAGE_MANAGER.test(all[start] ?? '')) {
    const at = managerAt(all, start);
    if (at >= 0) start = at;
  }
  const manager = PACKAGE_MANAGER.test(all[start] ?? '');
  const words = all
    .slice(start)
    .filter(w => w !== '' && !(manager && w === '}'));
  return words.length === 0 ? null : { words, manager };
}

// ---------------------------------------------------------------------------------------------------------------------
// The readings added to `commandsOf` (TPA's plan for the quotes, comments and `&` of a script): each reads the same script
// another way, and the rule takes their union (an install that any reading finds counts; a script is read as stopped
// only when every reading stops it). `commandsOf` above is frozen: nothing below changes what it reads, so no reading
// can make the rule miss what it found before.

// a line whose quotes are not read here: `$'…'`, `${…}` (not `${{ … }}`, which GitHub has replaced), `$(…)`, a backquote
// and `^` (the escape of cmd); such a line, and one that starts or ends inside a quote, is read only as `commandsOf` reads it
const UNSURE = /\$'|\$\{(?!\{)|\$\(|`|\^/;

/** The words of one command, read as `commandsOf` reads the words of a part; the words after a package manager unquoted. */
function commandOfWords(input) {
  const command = commandWords(input);
  if (command === null) return null;
  const { words, manager } = command;
  // the quotes of this line are read, so what the shell passes is the word without them (`npm "ci"`, `--prefix "my app"`)
  return manager ? words.map(dequote) : words;
}

/** A word as the shell passes it: quotes and escapes taken off (a line with an expansion is not read here). */
function dequote(word) {
  let out = '';
  let quote = null;
  for (let i = 0; i < word.length; i++) {
    const c = word[i];
    if (quote === "'") {
      if (c === "'") quote = null;
      else out += c;
      continue;
    }
    if (c === '\\' && i + 1 < word.length) out += escaped(quote, word[++i]);
    else if (c === quote) quote = null;
    else if (quote === null && (c === "'" || c === '"')) quote = c;
    else out += c;
  }
  return out;
}
// inside double quotes a backslash escapes only `$`, a backquote, `"` and itself; before another character it stays
const escaped = (quote, next) =>
  quote === '"' && !'$`"\\'.includes(next) ? `\\${next}` : next;

/** The length of the separator of commands at `i` outside quotes (0: none); `bare` is the last bare character before it. */
function separatorAt(line, i, bare) {
  const c = line[i];
  if (c === ';') return 1;
  if (c === '|') return pipeLength(line[i + 1], bare);
  return c === '&' ? ampersandLength(line[i + 1], bare) : 0;
}
// `||` and `|&` are two characters; the `|` of the redirection `>|` is none
const pipeLength = (next, bare) => {
  if (next === '|' || next === '&') return 2;
  return bare === '>' ? 0 : 1;
};
// `&&` is two characters; `2>&1`, `<&3` and `&>` are redirections; a lone `&` ends a command
const ampersandLength = (next, bare) => {
  if (next === '&') return 2;
  return bare === '>' || bare === '<' || next === '>' ? 0 : 1;
};

// the state of `quotedParts` while it reads a line
const newLineState = () => ({
  parts: [],
  words: [],
  word: '',
  started: false,
  quote: null,
  bare: '', // the last character outside quotes that no backslash escapes
});
function endWord(st) {
  if (st.started) st.words.push(st.word);
  st.word = '';
  st.started = false;
}
function endPart(st) {
  endWord(st);
  if (st.words.length > 0) st.parts.push(st.words);
  st.words = [];
}
// a character inside a quote; returns the index read up to
function quotedChar(line, i, st) {
  const c = line[i];
  st.word += c;
  if (st.quote === '"' && c === '\\' && i + 1 < line.length) {
    st.word += line[i + 1];
    return i + 1;
  }
  if (c === st.quote) st.quote = null;
  return i;
}
// a character outside quotes; returns the index read up to, or -1 at a comment
function bareChar(line, i, st) {
  const c = line[i];
  if (c === ' ' || c === '\t') {
    endWord(st);
    st.bare = c;
    return i;
  }
  if (c === '#' && !st.started) return -1;
  if (c === '\\') {
    st.started = true;
    st.word += c + (line[i + 1] ?? '');
    st.bare = '';
    return i + 1;
  }
  const sep = separatorAt(line, i, st.bare);
  if (sep > 0) {
    endPart(st);
    st.bare = '';
    return i + sep - 1;
  }
  st.started = true;
  if (c === "'" || c === '"') st.quote = c;
  st.word += c;
  st.bare = c;
  return i;
}

/**
 * The commands of a line whose quotes are read, as words that keep their quotes: split at `;`, `|`, `&&`, `||` and a lone
 * `&` outside quotes, a word that starts with `#` outside quotes ends the line, words split at blanks outside quotes. Also
 * the quote that is open at the end of the line. Each character is read once.
 */
function quotedParts(line) {
  const st = newLineState();
  for (let i = 0; i < line.length; i++) {
    i = st.quote === null ? bareChar(line, i, st) : quotedChar(line, i, st);
    if (i < 0) break;
  }
  endPart(st);
  return { parts: st.parts, open: st.quote };
}

// a line without a quote, a backslash, a `#` or a `&` is read by `quotedParts` as `commandsOf` reads it
const QUOTED_ONLY = /['"\\#&]/;

/**
 * The commands of a script read with its quotes where they can be read (a line that starts and ends outside quotes and has
 * no `UNSURE` construct): a `;` or `|` inside quotes does not split, a lone `&` and a comment after a command do, and the
 * words after a package manager are unquoted. Any other line is read as `commandsOf` reads it. Null when no line is read
 * differently from `commandsOf` (the reading adds nothing).
 */
export function quotedCommandsOf(run) {
  const lines = joinContinuations(run).split(/\r?\n/);
  const reads = [];
  let quote = null;
  let differs = false;
  for (const line of lines) {
    // a line without a quote or a backslash leaves the quote as it is (and is read as `commandsOf` reads it)
    if (!QUOTED_ONLY.test(line)) {
      reads.push(null);
      continue;
    }
    const read =
      quote === null && !UNSURE.test(line) ? quotedParts(line) : null;
    if (read === null || read.open !== null) {
      quote = quoteAfter(quote, line);
      reads.push(null);
    } else {
      differs = true;
      reads.push(read.parts);
    }
  }
  if (!differs) return null;
  const out = [];
  lines.forEach((line, n) => {
    // (one by one: a line of hundreds of thousands of commands would overflow the stack as spread arguments)
    if (reads[n] === null) for (const c of commandsOf(line)) out.push(c);
    else
      for (const part of reads[n]) {
        const words = commandOfWords(part);
        if (words !== null) out.push(words);
      }
  });
  return out;
}

/**
 * The pieces of a line cut where a command substitution opens (`$(` or an opening backquote outside single quotes), each
 * with the depth of substitutions at its cut (0: the cut is outside every substitution; the last piece has none, -1); a
 * `)` or a closing backquote becomes `;`. Single quotes are trusted only when `trustSingle` (see `substitutionCommandsOf`).
 * Each character is read once.
 */
function openPieces(line, trustSingle) {
  const st = {
    quote: null,
    backquoted: false,
    depth: 0,
    cur: '',
    pieces: [],
    trustSingle,
  };
  for (let i = 0; i < line.length; i++) i = pieceChar(line, i, st);
  st.pieces.push({ text: st.cur, depth: -1 });
  return {
    pieces: st.pieces,
    openQuote: st.quote === "'" || st.quote === "$'",
  };
}
const openPiece = st => {
  st.pieces.push({ text: st.cur, depth: st.depth });
  st.cur = '';
  st.depth++;
};
const closePiece = st => {
  st.cur += ';';
  st.depth = Math.max(0, st.depth - 1);
};
// one character of `openPieces`; returns the index read up to
function pieceChar(line, i, st) {
  if (st.quote === "'" || st.quote === "$'")
    return singleQuotedChar(line, i, st);
  const c = line[i];
  if (c === '\\') {
    st.cur += c + (line[i + 1] ?? '');
    return i + 1;
  }
  if (c === '$') return dollarChar(line, i, st);
  if (c === '`') {
    st.backquoted = !st.backquoted;
    if (st.backquoted) openPiece(st);
    else closePiece(st);
    return i;
  }
  if (c === ')') closePiece(st);
  else {
    st.quote = nextOpenQuote(st.quote, c, st.trustSingle);
    st.cur += c;
  }
  return i;
}
// a character inside `'…'` (nothing escapes) or `$'…'` (a backslash escapes: `$'it\\'s'` is one string); nothing opens
function singleQuotedChar(line, i, st) {
  const c = line[i];
  if (st.quote === "$'" && c === '\\') {
    st.cur += c + (line[i + 1] ?? '');
    return i + 1;
  }
  if (c === "'") st.quote = null;
  st.cur += c;
  return i;
}
// a `$`: `$(` opens a substitution, `$'` opens a string outside other quotes
function dollarChar(line, i, st) {
  const next = line[i + 1];
  if (next === '(') {
    openPiece(st);
    return i + 1;
  }
  if (next === "'" && st.quote === null && st.trustSingle) {
    st.quote = "$'";
    st.cur += "$'";
    return i + 1;
  }
  st.cur += '$';
  return i;
}
// a double quote opens or closes; a single quote opens only outside double quotes, and only where single quotes are
// trusted (a substitution still opens inside double quotes, as bash reads it)
const nextOpenQuote = (quote, c, trustSingle) => {
  if (c === '"') return quote === '"' ? null : (quote ?? '"');
  return c === "'" && quote === null && trustSingle ? "'" : quote;
};
const isManager = tokens => INSTALL_MANAGERS.includes(tokens[0]);

/**
 * The commands of one piece of `openPieces`. The command that a substitution cuts outside every substitution is left out
 * when it is a package manager's: `commandsOf` reads it whole, with the words after the substitution
 * (`npm ci --prefix "$(pwd)" --ignore-scripts`). A command inside a substitution, or one that ends before the cut
 * (`A=$(npm ci); B=$(date)`), is kept.
 */
function piecedCommands(text, depth) {
  const commands = commandsOf(text);
  if (depth !== 0 || commands.length === 0) return commands;
  // (a piece with a command has a part)
  const last = commandParts(text).at(-1).trim().split(/\s+/);
  const cut = commandOfWords(last.filter(Boolean));
  if (cut !== null && isManager(cut) && isManager(commands.at(-1)))
    commands.pop();
  return commands;
}

/**
 * The commands of a script with command substitutions opened (`X=$(npm ci)`, `` `npm ci` ``, `$( echo hi ) npm ci`): the
 * commands inside a substitution and after its end are read (see `piecedCommands` for the command a substitution cuts).
 * A comment line is not read. A line that ends inside a single quote is read again without trusting single quotes (it may
 * be the body of a heredoc or a string that spans lines: `Don't forget: $(npm ci)`). Only the installs and the cut-short
 * flags of this reading are taken.
 */
export function substitutionCommandsOf(run) {
  const out = [];
  for (const line of joinContinuations(run).split(/\r?\n/)) {
    if (!/\$\(|`/.test(line) || /^\s*#/.test(line)) continue;
    let read = openPieces(line, true);
    if (read.openQuote) read = openPieces(line, false);
    for (const { text, depth } of read.pieces)
      for (const c of piecedCommands(text, depth)) out.push(c);
  }
  return out;
}

// what may stand at the start of a command and hides it from `commandsOf`, one of a closed list: a case label that is a
// package manager's name (`npm)`, `"npm")`, `npm )`, the last of `npm|pnpm)`, `(npm)`), that the command follows without
// a blank (`a)npm`, `$(true)npm`), or that a package manager with no word after it follows (`*) yarn`), also after
// `case $x in`; the head of a function (`f() {`, `function f() {`, and `function f {` in front of a package manager);
// `command -p` / `command --` in front of a package manager; and a leading `((` (`((npm ci) || exit 1)`). `commandsOf`
// reads the other forms (`Linux) npm ci`, `command -p yarn install`) by itself. Fixed at the start of a part, no nested
// quantifier but `(?:\s+(?:-p|--))+`, whose every round takes a `-`.
const MANAGER_NAMES = `(?:${INSTALL_MANAGERS.join('|')})`;
const BEFORE_MANAGER = `(?=["']?${MANAGER_NAMES}["']?(?:\\s|$))`;
const PREFIX = new RegExp(
  `^\\s*(?:(?:case\\s+\\S+\\s+in\\s+)?(?:\\(?(["']?)${MANAGER_NAMES}\\1[ \\t]*\\)|\\$?\\(?[^\\s()]*\\)(?=\\S)|[^\\s()]*\\)\\s+${BEFORE_MANAGER})|(?:function\\s+)?[\\w.:-]+\\s*\\(\\s*\\)\\s*\\{?|function\\s+[\\w.:-]+\\s*\\{\\s*${BEFORE_MANAGER}|command(?:\\s+(?:-p|--))+\\s+${BEFORE_MANAGER}|\\(\\()`
);
const NAMES_MANAGER = new RegExp(MANAGER_NAMES);

// the first word that starts a comment (a `#` outside quotes at the start of a word), or -1
function commentAt(words) {
  let quote = null;
  for (let i = 0; i < words.length; i++) {
    if (quote === null && words[i].startsWith('#')) return i;
    quote = quoteAfter(quote, words[i]);
  }
  return -1;
}

/**
 * The commands of a script with one prefix (`PREFIX`) taken off the start of each part; the rest of the part, up to a
 * comment, is read as `commandsOf` reads the words of a part, the words after a package manager unquoted
 * (`commandOfWords`): `case "$PM" in` … `npm) npm ci ;;`, `f() { yarn; }`, `((npm ci) || exit 1)`. Only the installs
 * and the cut-short flags of this reading are taken, so a part whose rest names no package manager is not read.
 */
export function prefixCommandsOf(run) {
  const out = [];
  for (const part of commandParts(run)) {
    const m = PREFIX.exec(part);
    if (m === null) continue;
    const rest = part.slice(m[0].length);
    if (!NAMES_MANAGER.test(rest)) continue;
    const words = rest.trim().split(/\s+/);
    // (a comment is no word: `npm) npm ci # --ignore-scripts` runs the scripts; a `#` inside quotes is no comment)
    const comment = commentAt(words);
    const command = commandOfWords(
      (comment < 0 ? words : words.slice(0, comment)).filter(Boolean)
    );
    if (command !== null) out.push(command);
  }
  return out;
}
