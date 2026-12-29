/**
 * Makes `close()` of a BullMQ Queue / Worker / QueueEvents safe while it is still connecting (Redis down / unreachable).
 *
 * BullMQ's `RedisConnection` starts `init()` in its constructor and forwards a failure with
 * `this.initializing.catch(err => this.emit('error', err))`. `close()` on a connection that has not become ready calls
 * `removeAllListeners()`; if the in-flight connect attempt then ends (`end` event after the failed attempt), `init()`
 * rejects with the last connection error (for example `connect ECONNREFUSED`) and the `emit('error')` above finds no
 * listener, so EventEmitter throws it inside the `.catch` handler: an unhandled rejection from nobody's code (in a
 * worker it can take the process down while it shuts down; in a test run it shows up as "Errors 1 error").
 *
 * A listener added after `close()` returns survives (the `removeAllListeners()` has already run) and absorbs that one
 * late error. The error is the expected result of closing a connection that never opened, so nothing is logged (a
 * connection error while the instance is in use is logged by its own `error` listener).
 *
 * That is BullMQ 5 (seen with 5.81.5): 6.9.2 emits only when somebody listens. The listeners stay for the tests that fix
 * them, and both layouts are guarded: BullMQ 6 keeps the connections (a Worker has a second one, `blockingConnection`) in
 * the instance's `backend`, BullMQ 5 on the instance itself.
 *
 * What BullMQ 6 needs: `Worker.close()` waits for the connection to be ready before it closes it, so without Redis it
 * never ends. A worker that never connected has no job to wait for: it is closed at once (`force`; QueueEvents and Queue
 * do not read that argument).
 */
type Closable = { close(...args: never[]): Promise<void> };
type ErrorSink = {
  on?: (event: 'error', listener: () => void) => unknown;
  close?: (...args: unknown[]) => Promise<unknown>;
  status?: string;
};
type AnyClose = (...args: unknown[]) => Promise<void>;

const noop = (): void => undefined;

/**
 * Wraps one RedisConnection's own `close()` so the listener is added the moment that connection has closed. A Worker
 * awaits its two connections one after the other, so guarding only the instance's `close()` would leave the first
 * connection unprotected while the second one is still being waited for.
 */
function guardConnection(connection: ErrorSink | undefined): void {
  if (!connection || typeof connection.close !== 'function') return;
  const original = connection.close.bind(connection);
  connection.close = (...args: unknown[]) => {
    const closing = original(...args);
    connection.on?.('error', noop);
    return closing.finally(() => connection.on?.('error', noop));
  };
}

/** Arguments of `close()` (`Worker.close(force)`) pass through. */
export function guardBullmqClose<T extends Closable>(instance: T): T {
  const target = instance as unknown as { close: AnyClose };
  if (typeof target.close !== 'function') return instance; // a test double without close()
  // `connection` / `blockingConnection` are protected in BullMQ's typings; they are the emitters that rethrow
  type Owner = { connection?: ErrorSink; blockingConnection?: ErrorSink };
  const owner = instance as unknown as Owner & { backend?: Owner };
  const handles = [owner, owner.backend].flatMap(o => [
    o?.connection,
    o?.blockingConnection,
  ]);
  handles.forEach(guardConnection);
  const originalClose = target.close.bind(instance);
  const absorb = (): void =>
    handles.forEach(connection => connection?.on?.('error', noop));
  target.close = (...args) => {
    const neverConnected = owner.backend?.connection?.status === 'initializing';
    const closing = originalClose(...(neverConnected ? [true] : args));
    absorb();
    return closing.finally(absorb);
  };
  return instance;
}

/** The first name of `guardBullmqClose` (kept for existing callers). */
export const guardQueueClose = guardBullmqClose;
