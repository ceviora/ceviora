/**
 * A stand-in for `createProtectedHandler` (app/lib/auth/rbac) for the password change tests that are new since TDA-3:
 * it runs the handler with `req.user` set to the given user, with no token. Use it from a `vi.mock` factory:
 * `vi.mock('@/app/lib/auth/rbac', async () => (await import('./protected-handler-mock')).protectedHandlerAs('u1'))`.
 * Existing tests keep their own copies (they may not be changed).
 */
import type { NextRequest } from 'next/server';

type Handler = (req: NextRequest, ctx: unknown) => Promise<Response>;

export function protectedHandlerAs(userId: string | (() => string)) {
  return {
    createProtectedHandler:
      (handler: Handler) => (req: NextRequest, ctx: unknown) => {
        const id = typeof userId === 'function' ? userId() : userId;
        (req as unknown as { user: unknown }).user = { id };
        return handler(req, ctx);
      },
  };
}
