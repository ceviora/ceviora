/**
 * Per-event rate limit of a Socket.IO connection (SEC-10). The events listed are the ones that write or start work.
 * Names are the real event names the handlers register in server.ts (checked by tests/unit/auth/socket-handshake.test.ts).
 */
export const RATE_LIMITED_SOCKET_EVENTS: readonly string[] = [
  'notifications:update-preferences',
];

export interface RateLimitableSocket {
  on: (event: string, listener: (...args: any[]) => void) => unknown;
}

/**
 * Wrap `socket.on` so a listener of a limited event runs only while `allow(event)` is true; otherwise `onLimited(event)`
 * runs instead. Call it BEFORE any handler is registered: `socket.on` is replaced, so listeners registered earlier
 * are not covered (that is how the first version of this wrapper did nothing).
 */
export function applySocketEventRateLimit(
  socket: RateLimitableSocket,
  allow: (event: string) => boolean,
  onLimited: (event: string) => void,
  events: readonly string[] = RATE_LIMITED_SOCKET_EVENTS
): void {
  const originalOn = socket.on.bind(socket);
  const limited = new Set(events);
  socket.on = function (event: string, listener: (...args: any[]) => void) {
    if (!limited.has(event)) return originalOn(event, listener);
    return originalOn(event, function (this: unknown, ...args: any[]) {
      if (!allow(event)) {
        onLimited(event);
        return undefined;
      }
      return listener.apply(this, args);
    });
  };
}
