// @vitest-environment node
// A real process that gets the signal while its work runs: the work ends first (app/lib/shutdown.ts).
import { spawn } from 'node:child_process';
import { expect, it } from 'vitest';

// Shuts down like worker.ts. It loads the modules that used to end the process on a signal by themselves; its work takes
// `argv[0]` ms to end, with a limit of `argv[1]` ms.
const SCRIPT = `
import '@/app/api/_lib/queue/manager';
import { prisma } from '@/app/lib/prisma';
import { shutDownOnSignal } from '@/app/lib/shutdown';

const [workMs, limitMs] = process.argv.slice(-2).map(Number);
shutDownOnSignal({
  limitMs,
  stop: async () => {
    process.stdout.write('stopping\\n');
    await new Promise(resolve => setTimeout(resolve, workMs));
    process.stdout.write('work ended\\n');
  },
  last: () => prisma.$disconnect(),
});
setInterval(() => undefined, 1000);
process.stdout.write('ready\\n');
`;

const run = (
  workMs: number,
  limitMs: number,
  onLine: (line: string, kill: (signal: NodeJS.Signals) => void) => void
) =>
  new Promise<{ code: number | null; signal: string | null; out: string }>(
    resolve => {
      const child = spawn(
        process.execPath,
        [
          // (not the tsx command: under load it kills its child before that has answered the signal)
          '--import',
          'tsx',
          '--input-type=module',
          '-e',
          SCRIPT,
          String(workMs),
          String(limitMs),
        ],
        {
          env: {
            PATH: process.env['PATH'],
            NODE_ENV: 'test',
            DATABASE_URL: 'postgresql://x:x@127.0.0.1:1/x',
            REDIS_URL: 'redis://127.0.0.1:1',
          },
          stdio: ['ignore', 'pipe', 'ignore'],
        }
      );
      let out = '';
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        out += chunk;
        for (const line of chunk.split('\n').filter(Boolean))
          onLine(line, signal => child.kill(signal));
      });
      child.on('close', (code, signal) => resolve({ code, signal, out }));
    }
  );

it.each(['SIGTERM', 'SIGINT'] as const)(
  'ends its work after %s, and exits with 0',
  async signal => {
    const end = await run(700, 20_000, (line, kill) => {
      if (line === 'ready') kill(signal);
    });
    expect(end).toMatchObject({ code: 0, signal: null });
    expect(end.out).toContain('work ended');
  },
  30_000
);

it('exits with 0 at the limit when the work does not end', async () => {
  const end = await run(60_000, 300, (line, kill) => {
    if (line === 'ready') kill('SIGTERM');
  });
  expect(end).toMatchObject({ code: 0, signal: null });
  expect(end.out).not.toContain('work ended');
}, 30_000);

it('a second Ctrl+C does not wait; a second SIGTERM and the same Ctrl+C twice do', async () => {
  const twice = (second: NodeJS.Signals, afterMs: number) =>
    run(2500, 20_000, (line, kill) => {
      if (line === 'ready') kill('SIGINT');
      if (line === 'stopping') setTimeout(() => kill(second), afterMs);
    });
  const [ctrlC, term, same] = await Promise.all([
    twice('SIGINT', 1000),
    twice('SIGTERM', 1000),
    twice('SIGINT', 0),
  ]);
  expect(ctrlC.code).toBe(130);
  expect(ctrlC.out).not.toContain('work ended');
  for (const end of [term, same]) {
    expect(end.code).toBe(0);
    expect(end.out).toContain('work ended');
  }
}, 30_000);
