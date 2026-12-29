/**
 * Reading the password of `pnpm user:create`. It is never an argument or an environment variable (a shell history and
 * `ps` would keep it): from a terminal it is asked twice without echo, otherwise it is the first line of standard input.
 */
import type { Readable, Writable } from 'node:stream';

export type PasswordInput = Readable & {
  isTTY?: boolean;
  setRawMode?: (mode: boolean) => unknown;
};

/** Far above the longest password the app takes: a pipe without a line break is not read to its end. */
const MAX_LINE = 8192;

/** The first line of a stream, without its line ending; null for an empty stream. */
async function readFirstLine(input: Readable): Promise<string | null> {
  let buffer = '';
  input.setEncoding('utf8');
  for await (const chunk of input) {
    buffer += chunk as string;
    const end = buffer.indexOf('\n');
    if (end >= 0) return buffer.slice(0, end).replace(/\r$/, '');
    if (buffer.length > MAX_LINE) return buffer;
  }
  return buffer.length > 0 ? buffer.replace(/\r$/, '') : null;
}

type Typed = { line: string } | { stopped: 'cancelled' | 'unusable-key' };

/**
 * Listens to the terminal with the echo off. The returned function gives it back; an error that comes after that (a
 * terminal that went away) is ignored, since the answer is known by then.
 */
function listenHidden(
  input: PasswordInput,
  onData: (chunk: string) => void,
  onGone: () => void
): () => void {
  const gone = ['end', 'close', 'error'];
  input.setRawMode?.(true);
  input.setEncoding('utf8');
  input.on('data', onData);
  for (const event of gone) input.on(event, onGone);
  input.resume();
  return () => {
    input.off('data', onData);
    for (const event of gone) input.off(event, onGone);
    input.once('error', () => undefined);
    input.setRawMode?.(false);
    input.pause();
  };
}

/**
 * One line typed at a terminal, not echoed. Ctrl-C, Ctrl-D and a terminal that goes away cancel. Any other control
 * character but backspace spoils the line: nothing is shown, so the rest of an arrow key (`[D`) or a lost tab would become
 * a password that the person does not know. The line is still read to its end: what is typed after an early return would
 * go to the shell, which shows it and keeps it in its history. For the same reason the echo is off before the prompt is
 * out (a script answers at once).
 */
function promptHidden(
  input: PasswordInput,
  output: Writable,
  label: string
): Promise<Typed> {
  return new Promise(resolve => {
    const typed: string[] = [];
    let spoiled = false;
    const finish = (result: Typed) => {
      stop();
      output.write('\n');
      resolve(result);
    };
    const onGone = () => finish({ stopped: 'cancelled' });
    const onData = (chunk: string) => {
      // by code point: a backspace takes a whole character away
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n')
          return finish(
            spoiled ? { stopped: 'unusable-key' } : { line: typed.join('') }
          );
        if (ch === '\u0003' || ch === '\u0004') return onGone();
        if (ch === '\u007f' || ch === '\b') typed.pop();
        else if (/\p{Cc}/u.test(ch)) spoiled = true;
        else typed.push(ch);
      }
    };
    const stop = listenHidden(input, onData, onGone);
    output.write(label);
  });
}

/** How long to wait for a second line (or its next key) after a spoiled first one. */
const SECOND_LINE_WAIT_MS = 3000;

/**
 * Takes the line typed after a spoiled first one, unseen: who does not look at the screen types the second line all the
 * same, and it would go to the shell. It ends with that line, with Ctrl-C or Ctrl-D, or when no key comes.
 */
function swallowLine(input: PasswordInput): Promise<void> {
  return new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer);
      stop();
      resolve();
    };
    const wait = () => setTimeout(finish, SECOND_LINE_WAIT_MS);
    let timer = wait();
    const onData = (chunk: string) => {
      if (/[\r\n\u0003\u0004]/.test(chunk)) return finish();
      clearTimeout(timer);
      timer = wait();
    };
    const stop = listenHidden(input, onData, finish);
  });
}

export type PasswordRead =
  | { ok: true; password: string }
  | { ok: false; reason: 'empty' | 'mismatch' | 'cancelled' | 'unusable-key' };

/** The password for a new account: twice from a terminal (they must match), one line from a pipe. */
export async function readNewPassword(
  input: PasswordInput,
  output: Writable
): Promise<PasswordRead> {
  if (!input.isTTY) {
    const line = await readFirstLine(input);
    return line ? { ok: true, password: line } : { ok: false, reason: 'empty' };
  }
  const first = await promptHidden(input, output, 'Password: ');
  if ('stopped' in first) {
    if (first.stopped === 'unusable-key') {
      output.write('This line cannot be used. Press Enter to end.\n');
      await swallowLine(input);
    }
    return { ok: false, reason: first.stopped };
  }
  const second = await promptHidden(input, output, 'Password (again): ');
  if ('stopped' in second) return { ok: false, reason: second.stopped };
  if (first.line !== second.line) return { ok: false, reason: 'mismatch' };
  return first.line
    ? { ok: true, password: first.line }
    : { ok: false, reason: 'empty' };
}
