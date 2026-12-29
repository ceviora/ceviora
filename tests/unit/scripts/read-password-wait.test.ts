// @vitest-environment node
/** After a spoiled first line the second one is swallowed: every key starts the wait again, so a slow typist is covered. */
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readNewPassword } from '@/scripts/lib/read-password';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

it('waits 3 seconds from the last key, not from the first line', async () => {
  const input = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: vi.fn(),
  });
  let done = false;
  const read = readNewPassword(input, new PassThrough()).finally(() => {
    done = true;
  });
  input.write('Head\t\r');
  await vi.advanceTimersByTimeAsync(0);
  for (const key of ['S', 'e', 'c']) {
    await vi.advanceTimersByTimeAsync(2900);
    expect(done).toBe(false);
    input.write(key);
    await vi.advanceTimersByTimeAsync(0);
  }
  await vi.advanceTimersByTimeAsync(2900);
  expect(done).toBe(false);
  await vi.advanceTimersByTimeAsync(200);
  expect(await read).toEqual({ ok: false, reason: 'unusable-key' });
});
