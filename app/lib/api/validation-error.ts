/**
 * ValidationError without Next.js imports. error-handler.ts imports next/server (NextResponse), which the custom
 * server (server.ts, Socket.IO) cannot load before Next.js has started; code shared with the custom server, such as
 * the crawler URL checks, throws this class from here. error-handler.ts re-exports it, so `instanceof` still matches.
 */
export class ValidationError extends Error {
  constructor(
    message: string,
    public details?: any
  ) {
    super(message);
    this.name = 'ValidationError';
  }
}
