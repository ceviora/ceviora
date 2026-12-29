/**
 * The name of the header server.ts sets to the resolved client address (see lib/client-ip.ts).
 * Kept in a file with no imports so code that can be bundled for the browser (the isomorphic logger) can use the
 * name and the shape check without pulling in `node:net`.
 */
export const CLIENT_IP_HEADER = 'x-ceviora-client-ip';

/**
 * A cheap shape check for the value of CLIENT_IP_HEADER (digits and dots, or hex digits and colons; at most 45
 * characters). It is not a full parse: lib/client-ip.ts `cleanIp` (node:net) is the strict one. This one only keeps
 * free text out of a log line where node:net is not available.
 */
export function looksLikeIp(value: string | null | undefined): value is string {
  if (!value || value.length > 45) return false;
  return (
    /^[0-9]{1,3}(?:\.[0-9]{1,3}){3}$/.test(value) ||
    (/^[0-9a-f:.]{2,45}$/i.test(value) && value.includes(':'))
  );
}

const TRUST_KEY = Symbol.for('ceviora.clientIpHeadersNormalized');

/** The process-wide object that holds the process-level marks (see markClientIpHeadersTrusted). */
export const processMarks = globalThis as unknown as Record<symbol, unknown>;

/**
 * server.ts calls this once at startup, before it handles a request: from then on every request has passed through
 * normalizeClientIpHeaders(), so CLIENT_IP_HEADER can be believed. The mark lives on `globalThis` under a registered
 * symbol, not in a module variable (the Next.js route bundles and server.ts are separate module instances in one
 * process) and not in an environment variable (an operator or a `.env` file could set that without server.ts running).
 * Only server.ts calls it (tests/unit/security/client-ip-mark-callers.test.ts).
 */
export function markClientIpHeadersTrusted(): void {
  processMarks[TRUST_KEY] = true;
}

/** Test helper: forget the mark (see markClientIpHeadersTrusted). */
export function clearClientIpHeadersTrusted(): void {
  delete processMarks[TRUST_KEY];
}

/**
 * True when server.ts normalized the headers of this process's requests. False on a path that skips server.ts (for
 * example `pnpm dev:next`), where a client can write CLIENT_IP_HEADER itself. Safe in a browser bundle (no node:*).
 */
export function clientIpHeadersTrusted(): boolean {
  // an own property only: a symbol put on Object.prototype does not count
  return (
    Object.prototype.hasOwnProperty.call(processMarks, TRUST_KEY) &&
    processMarks[TRUST_KEY] === true
  );
}
