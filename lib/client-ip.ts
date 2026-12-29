import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';
import {
  CLIENT_IP_HEADER,
  clientIpHeadersTrusted,
  processMarks,
} from './client-ip-header';
import { logger } from '../app/lib/monitoring/logger';
import { readIntEnv } from './config/int-env';

/**
 * The client address that rate limiting, account lockout and audit logs key on (SEC-11).
 *
 * `X-Forwarded-For` is written by the client unless a proxy of ours overwrites it, so it is trusted only for as many
 * hops as `TRUSTED_PROXY_HOPS` says (default 0: trust nothing, use the address of the TCP peer). With N trusted
 * proxies the client is the Nth address from the right of `X-Forwarded-For` (each proxy appends the address it
 * received the connection from; the last proxy's own address is the TCP peer). Anything a client prepends is to the
 * left and ignored.
 *
 * Next.js route handlers cannot see the TCP peer, so the custom server (server.ts) runs `normalizeClientIpHeaders()`
 * on every incoming request before Next.js handles it: `x-forwarded-for` and `x-real-ip` are replaced by the one
 * resolved address (or removed). Route code then calls `getClientIp(headers)` and never parses the header itself.
 * This file has no Next.js import, so server.ts (bundled by scripts/build-server.mjs) can use it.
 */

export const MAX_TRUSTED_PROXY_HOPS = 10;

const TRUSTED_PROXY_HOPS_SPEC = {
  name: 'TRUSTED_PROXY_HOPS',
  min: 0,
  max: MAX_TRUSTED_PROXY_HOPS,
  fallback: 0,
} as const;

/** `TRUSTED_PROXY_HOPS`: a whole number from 0 to 10. Unset, empty or invalid -> 0 (trust no proxy). */
export function trustedProxyHops(env: NodeJS.ProcessEnv = process.env): number {
  return readIntEnv(TRUSTED_PROXY_HOPS_SPEC, env).value;
}

/** Why TRUSTED_PROXY_HOPS is unusable (set, but not a whole number from 0 to 10), or null (unset, empty or valid). */
export function trustedProxyHopsProblem(
  raw: string | undefined
): string | null {
  return readIntEnv(TRUSTED_PROXY_HOPS_SPEC, {
    [TRUSTED_PROXY_HOPS_SPEC.name]: raw,
  }).problem;
}

/** A valid IP address without brackets, port or an IPv4-mapped IPv6 prefix; null for anything else. */
export function cleanIp(value: string | null | undefined): string | null {
  let ip = (value ?? '').trim();
  if (ip.startsWith('[') && ip.endsWith(']')) ip = ip.slice(1, -1);
  if (/^::ffff:\d+\.\d+\.\d+\.\d+$/i.test(ip)) ip = ip.slice('::ffff:'.length);
  return isIP(ip) ? ip : null;
}

export const UNKNOWN_CLIENT_IP = 'unknown';

/** The 8 groups of an IPv6 address (a zone id is cut), or null when the text is not one. */
function ipv6Parts(ip: string): number[] | null {
  if (isIP(ip) !== 6) return null;
  try {
    return ipaddr.IPv6.parse(ip.split('%')[0] as string).parts;
  } catch {
    // A parser that refuses what `isIP` accepts must not break a request: the address is then used as it is
    return null;
  }
}

const dotted = (high: number, low: number) =>
  `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;

/**
 * The IPv4 address an IPv6 address carries, or null: IPv4-mapped (`::ffff:a.b.c.d`, in any writing), NAT64
 * (`64:ff9b::/96`) and IPv4-compatible (`::/96`, but not `::` and `::1`). Such an address is one IPv4 client, so it
 * is counted as that IPv4 address and not as the /64 (which is the same for every client behind the gateway).
 */
function embeddedIpv4(parts: number[]): string | null {
  const [p0, p1, , , , p5, p6, p7] = parts as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const zeros = (from: number, to: number) =>
    parts.slice(from, to).every(g => g === 0);
  const carried = dotted(p6, p7);
  if (zeros(0, 5) && p5 === 0xffff) return carried;
  if (p0 === 0x64 && p1 === 0xff9b && zeros(2, 6)) return carried;
  if (zeros(0, 6) && (p6 !== 0 || p7 > 1)) return carried;
  return null;
}

/**
 * The address a rate limiter counts. An IPv4 address is its own key, and so is an IPv6 address that carries one (see
 * `embeddedIpv4`). Any other IPv6 address is rounded to its /64: a host or a subscriber is given a whole /64 and can
 * change the other 64 bits at will, so a key per address is a key per request. 'unknown' and anything that is not an
 * IP address are returned as they came.
 */
export function rateLimitIpKey(ip: string): string {
  const parts = ipv6Parts(ip);
  if (!parts) return ip;
  return (
    embeddedIpv4(parts) ??
    `${parts
      .slice(0, 4)
      .map(g => g.toString(16))
      .join(':')}::/64`
  );
}

/**
 * A coarser key for the same address, the /48 of an IPv6 address (a site is usually given a /48 and spreads a flood
 * over its /64s), or null when the address has no coarser key (IPv4, an IPv6 address that carries one, not an IP).
 */
export function rateLimitCoarseIpKey(ip: string): string | null {
  const parts = ipv6Parts(ip);
  if (!parts || embeddedIpv4(parts)) return null;
  return `${parts
    .slice(0, 3)
    .map(g => g.toString(16))
    .join(':')}::/48`;
}

/**
 * Resolve the client address from the TCP peer and the `X-Forwarded-For` header value.
 * - hops 0: the peer, whatever the header says.
 * - hops N: the Nth address from the right of the header; when the header is shorter than N (the request did not
 *   come through the proxies we trust) or the address is not a valid IP, the peer (fail closed to the proxy).
 */
export function resolveClientIp(input: {
  remoteAddress?: string | null;
  xForwardedFor?: string | string[] | null;
  hops?: number;
}): string {
  const peer = cleanIp(input.remoteAddress) ?? UNKNOWN_CLIENT_IP;
  const hops = input.hops ?? 0;
  if (hops <= 0) return peer;
  const header = Array.isArray(input.xForwardedFor)
    ? input.xForwardedFor.join(',')
    : (input.xForwardedFor ?? '');
  const chain = header
    .split(',')
    .map(part => part.trim())
    .filter(Boolean);
  if (chain.length < hops) return peer;
  return cleanIp(chain[chain.length - hops]) ?? peer;
}

/**
 * The only header getClientIp() reads. server.ts deletes whatever the client sent under this name and sets it to the
 * resolved address, so it is trustworthy only because every request passes through normalizeClientIpHeaders().
 * A request that did not (a test, `next start` without server.ts) has no such header, and getClientIp() answers
 * 'unknown' instead of trusting x-forwarded-for. On a path that does not go through server.ts (for example
 * `pnpm dev:next`) the client could write this header itself, so server.ts also sets a process-level mark at startup
 * (the mark in lib/client-ip-header.ts) and getClientIp() answers 'unknown' while the mark is absent.
 */
export { CLIENT_IP_HEADER };
export { clientIpHeadersTrusted };

/** Headers a client can send that something might mistake for identity or address; removed on every request. */
export const UNTRUSTED_HEADERS = [
  'cf-connecting-ip',
  'x-client-ip',
  'x-remote-addr',
  'x-user-id',
  'forwarded',
  'true-client-ip',
  'x-cluster-client-ip',
  'fastly-client-ip',
  'x-original-forwarded-for',
] as const;

/** The parts of a Node `IncomingMessage` that normalizeClientIpHeaders touches. */
export interface NodeRequestLike {
  headers: Record<string, string | string[] | undefined>;
  socket?: { remoteAddress?: string | undefined } | null;
}

/** What normalizeClientIpHeaders found, for the operator's logs and metrics. */
export interface NormalizeResult {
  ip: string;
  /** The request carried x-forwarded-for while no proxy is trusted (hops 0): it was ignored. */
  ignoredForwardedFor: boolean;
}

/**
 * Overwrite the forwarding headers of an incoming Node request. Call it once, first, in the `http` request handler:
 * - CLIENT_IP_HEADER is deleted (a client could send it) and set to the resolved address (omitted when unknown);
 * - `x-forwarded-for` / `x-real-ip` (still read by code that has not moved to getClientIp) are replaced by the same
 *   address, or removed when it is unknown;
 * - `cf-connecting-ip`, `x-client-ip`, `x-remote-addr`, `x-user-id` are removed: nothing legitimate sends them to us, and
 *   `x-user-id` used to be mixed into a rate-limit key.
 */
export function normalizeClientIpHeaders(
  req: NodeRequestLike,
  hops: number = trustedProxyHops()
): NormalizeResult {
  const forwarded = req.headers['x-forwarded-for'];
  const ip = resolveClientIp({
    remoteAddress: req.socket?.remoteAddress,
    xForwardedFor: forwarded,
    hops,
  });
  delete req.headers[CLIENT_IP_HEADER];
  for (const name of UNTRUSTED_HEADERS) delete req.headers[name];
  if (ip === UNKNOWN_CLIENT_IP) {
    delete req.headers['x-forwarded-for'];
    delete req.headers['x-real-ip'];
  } else {
    req.headers[CLIENT_IP_HEADER] = ip;
    req.headers['x-forwarded-for'] = ip;
    req.headers['x-real-ip'] = ip;
  }
  return {
    ip,
    ignoredForwardedFor: hops <= 0 && !!forwarded && forwarded.length > 0,
  };
}

/** The warning of warnUntrustedOnce; scripts/smoke-server.sh greps the app log for exactly this text. */
export const UNTRUSTED_CLIENT_IP_WARNING =
  'The client address is unknown: this process did not start through server.ts, so client address headers are not trusted';

const WARNED_KEY = Symbol.for('ceviora.clientIpUntrustedWarned');

/** One warning per process (the flag is on globalThis: route bundles are separate module instances). */
function warnUntrustedOnce(): void {
  if (processMarks[WARNED_KEY]) return;
  processMarks[WARNED_KEY] = true;
  logger.warn(UNTRUSTED_CLIENT_IP_WARNING);
}

/**
 * The client address of a request, as set by server.ts (CLIENT_IP_HEADER only; never x-forwarded-for / x-real-ip).
 * 'unknown' when server.ts has not marked this process as normalizing headers (a path that skips it lets the client
 * write the header; see the note on CLIENT_IP_HEADER), or when the header is absent or not an IP address.
 */
export function getClientIp(request: {
  headers: { get(name: string): string | null };
}): string {
  if (!clientIpHeadersTrusted()) {
    warnUntrustedOnce();
    return UNKNOWN_CLIENT_IP;
  }
  return cleanIp(request.headers.get(CLIENT_IP_HEADER)) ?? UNKNOWN_CLIENT_IP;
}
