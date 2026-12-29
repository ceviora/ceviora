// @vitest-environment node
// `Worker.close()` of BullMQ 6 waits for a connection that never became ready: without Redis a shutdown would hang.
import { expect, it, vi } from 'vitest';
import { Worker } from 'bullmq';
import { guardBullmqClose } from '@/lib/config/bullmq-close-guard';

vi.unmock('bullmq');

it.each([0, 100])(
  'a worker that never reached Redis closes at once (after %i ms)',
  async wait => {
    const worker = guardBullmqClose(
      new Worker('never', async () => undefined, {
        connection: { host: '127.0.0.1', port: 1, maxRetriesPerRequest: null },
      })
    );
    worker.on('error', () => undefined);
    await new Promise(resolve => setTimeout(resolve, wait));
    const end = await Promise.race([
      worker.close().then(() => 'closed'),
      new Promise(resolve => setTimeout(() => resolve('still open'), 3000)),
    ]);
    expect(end).toBe('closed');
  }
);

it('only then: a connected worker is closed with the arguments of the caller', async () => {
  const close = vi.fn(async () => undefined);
  const instance = (status: string) =>
    guardBullmqClose({ close, backend: { connection: { status } } });
  await instance('ready').close();
  expect(close).toHaveBeenLastCalledWith();
  await instance('initializing').close();
  expect(close).toHaveBeenLastCalledWith(true);
});
