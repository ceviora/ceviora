// The characters that must not reach a CI log, a terminal or one line of a GitHub body from text the CLI did not write
// (a server, a lockfile, a workflow, an API): control characters (C0 and C1, so no ANSI escapes and no line breaks),
// format characters (bidi marks, overrides and isolates, zero-width characters, U+061C, U+00AD, tag characters, the
// interlinear annotation marks), the line and paragraph separators, and every default-ignorable code point (variation
// selectors, U+034F, U+115F, U+3164, U+FFA0, and the unassigned ones such as U+2065). One definition for every command of
// the CLI, the replay commands included. It is a filter for display only: never use it to build a key, since what it
// matches follows the Unicode version of the Node that runs it. No dependencies.

/** The class body, for a caller that needs a variant (such as keeping `\n` and `\t`): `new RegExp(`[${UNSAFE_CLASS}]`, 'gu')`. */
export const UNSAFE_CLASS =
  '\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}\\p{Default_Ignorable_Code_Point}';

/**
 * Every unsafe character, one code point at a time (global and `u`: an astral tag character is one match). For
 * `String.prototype.replace` / `replaceAll` only: a global RegExp keeps `lastIndex` between `.test()` / `.exec()` calls,
 * so a check builds its own RegExp from `UNSAFE_CLASS` without `g` (TPA-3).
 */
export const UNSAFE = new RegExp(`[${UNSAFE_CLASS}]`, 'gu');

/**
 * One line for a CI log: the unsafe characters become spaces, and what a runner would act on is broken: `##[` and
 * `##vso[` anywhere (the runner's old command form is read at any place of a line), and `::` at the start after spaces
 * (the runner trims the line before it looks for `::`). The replacement is a space, so removing a character can not
 * join `:` and `:` or `#` and `[` (SEC-9, CRO-9, SEC-2).
 */
export const logLine = value =>
  String(value ?? '')
    .replace(UNSAFE, ' ')
    .replace(/##(?=(?:vso)?\[)/gi, '# #')
    .replace(/^(\s*)::/, '$1: :');
