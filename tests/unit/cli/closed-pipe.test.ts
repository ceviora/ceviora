/** `ceviora-… | head` closes the pipe before the command has written everything. That is not an error of the command. */
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ignoreClosedPipe } from '../../../cli/lib/closed-pipe.mjs';

const cli = resolve(__dirname, '../../../cli');
const manifest = JSON.parse(
  readFileSync(join(cli, 'package.json'), 'utf8')
) as { bin: Record<string, string> };

/** Runs a command whose reader leaves before the first line. */
function runUnread(name: string, args: string[], cwd = cli) {
  return new Promise<{ code: number | null; stderr: string }>(
    (done, failed) => {
      const child = spawn(
        process.execPath,
        [join(cli, `bin/ceviora-${name}.mjs`), ...args],
        { cwd, stdio: ['ignore', 'pipe', 'pipe'] }
      );
      let stderr = '';
      child.stderr.on('data', chunk => (stderr += chunk));
      child.stdout.destroy();
      child.on('error', failed);
      child.on('close', code => done({ code, stderr }));
    }
  );
}

describe('when nobody reads the output any more', () => {
  it.each([
    ['check', '--help'],
    ['credentials', '--help'],
    ['issues', '--help'],
    ['replay', '--help'],
    ['replay', 'demo'],
    ['vendors', '--help'],
    ['workflows', '--help'],
  ])('ceviora-%s %s ends as usual, without a stack trace', async (...args) => {
    const [name, ...rest] = args;
    expect(await runUnread(name, rest)).toEqual({ code: 0, stderr: '' });
  });

  it('a check that finds something still fails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ceviora-pipe-'));
    try {
      // Put together here, so that this file has no token in it.
      writeFileSync(
        join(dir, 'config.js'),
        `const token = '${'ghp_'}${'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'}';\n`
      );
      const read = await new Promise<number | null>(done =>
        spawn(process.execPath, [join(cli, 'bin/ceviora-credentials.mjs')], {
          cwd: dir,
          stdio: 'ignore',
        }).on('close', done)
      );
      const { code, stderr } = await runUnread('credentials', [], dir);
      expect(stderr).not.toMatch(/EPIPE|at .*\.mjs/);
      expect(code).toBe(read);
      expect(code).not.toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('every command listens, on both streams', () => {
    for (const name of Object.keys(manifest.bin))
      expect(readFileSync(join(cli, `bin/${name}.mjs`), 'utf8'), name).toMatch(
        /^ignoreClosedPipe\(\);\n(main|runCli)\(/m
      );
  });

  it('any other error of the stream is not hidden', () => {
    const stream = new EventEmitter();
    ignoreClosedPipe([stream as unknown as NodeJS.WriteStream]);
    const fail = (code: string) => () =>
      stream.emit('error', Object.assign(new Error(code), { code }));
    expect(fail('EPIPE')).not.toThrow();
    expect(fail('ENOSPC')).toThrow('ENOSPC');
  });

  it('stays quiet however often it is told, and on the stream for errors too', async () => {
    const stream = new EventEmitter();
    ignoreClosedPipe([stream as unknown as NodeJS.WriteStream]);
    const told = () =>
      stream.emit('error', Object.assign(new Error('gone'), { code: 'EPIPE' }));
    told();
    expect(told).not.toThrow();

    const code = await new Promise<number | null>((done, failed) => {
      const child = spawn(
        process.execPath,
        [join(cli, 'bin/ceviora-credentials.mjs'), '--no-such-option'],
        { stdio: ['ignore', 'pipe', 'pipe'] }
      );
      child.stdout.resume();
      child.stderr.destroy();
      child.on('error', failed);
      child.on('close', done);
    });
    // The code for a wrong option, not the 1 of a crash.
    expect(code).toBe(2);
  });

  it('ceviora-check started by its file ends quietly too', async () => {
    const { code, stderr } = await new Promise<{
      code: number | null;
      stderr: string;
    }>((done, failed) => {
      const child = spawn(
        process.execPath,
        [join(cli, 'ceviora-check.mjs'), '--help'],
        { stdio: ['ignore', 'pipe', 'pipe'] }
      );
      let text = '';
      child.stderr.on('data', chunk => (text += chunk));
      child.stdout.destroy();
      child.on('error', failed);
      child.on('close', exit => done({ code: exit, stderr: text }));
    });
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
  });

  it('ceviora-check started by its file keeps its code when nobody reads the errors', async () => {
    const code = await new Promise<number | null>((done, failed) => {
      const child = spawn(
        process.execPath,
        [join(cli, 'ceviora-check.mjs'), '--no-such-option'],
        { stdio: ['ignore', 'pipe', 'pipe'] }
      );
      child.stdout.resume();
      child.stderr.destroy();
      child.on('error', failed);
      child.on('close', done);
    });
    expect(code).toBe(2);
  });
});
