import { lookup as dnsLookup } from 'node:dns/promises';
import type { IncomingMessage } from 'node:http';
import { request as httpsRequest, type RequestOptions } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { PassThrough, Readable, type Transform } from 'node:stream';
import {
  constants as zlibConstants,
  createBrotliDecompress,
  createGunzip,
  createInflate,
} from 'node:zlib';
import ipaddr from 'ipaddr.js';
import { SECURITY_CONFIG } from '@/app/api/_lib/config/security';

/**
 * Outbound requests to a URL a user supplied (notification webhooks, Slack) must not reach our own network (SSRF,
 * CWE-918). `assertSafeOutboundUrl()` checks, before every send:
 *  - https only (no http, even in development: a local receiver can use a tunnel; loopback is never allowed);
 *  - no credentials in the URL; host not on the SSRF blocklist (SECURITY_CONFIG) or an internal suffix;
 *  - every address the name resolves to (or the IP literal itself) is global unicast: private, loopback, link-local
 *    (169.254.169.254 metadata), carrier-grade NAT, IPv4-mapped, ULA, 6to4 / Teredo / NAT64 and reserved ranges are refused.
 * `safeOutboundFetch()` also sends with `redirect: 'manual'` and validates every hop (at most 3).
 *
 * DNS rebinding: the name is resolved ONCE per hop. `safeOutboundFetch()` hands the validated addresses to
 * `pinnedFetch()` (node:https with a `lookup` that returns only those addresses, TLS `servername` and the certificate
 * check on the original host name), so a second DNS answer can never choose the peer. `pinnedFetch` is also the
 * default `fetch` of the callers (news crawler, robots.txt, vendor feeds, webhook, Slack); a caller that injects its own
 * `fetchImpl` (tests) gets the addresses under the PINNED_ADDRESSES key of `init`.
 * Not supported: an egress proxy. The connection is direct; through a proxy the name would be resolved on the proxy's
 * side and could not be pinned.
 * No Next.js imports: usable from the server bundle and the worker.
 */

export class UnsafeOutboundUrlError extends Error {
  readonly code: string;
  constructor(code: string) {
    // The message is generic on purpose: it can reach a response or a log, and must not describe our network.
    super('Destination not allowed');
    this.name = 'UnsafeOutboundUrlError';
    this.code = code;
  }
}

export const MAX_OUTBOUND_REDIRECTS = 3;
const INTERNAL_SUFFIXES = [
  '.internal',
  '.local',
  '.localhost',
  '.localdomain',
  '.lan',
  '.intranet',
  '.corp',
  '.home',
];

export interface OutboundUrlOptions {
  /** Exact hostnames allowed (e.g. ['hooks.slack.com']). Everything else is refused. */
  allowedHosts?: readonly string[];
  /** DNS resolver, for tests. */
  lookup?: (host: string) => Promise<Array<{ address: string }>>;
  /**
   * An extra, caller-specific rule (a port, a domain allowlist). It runs last in `checkOutboundUrl`, so it runs on
   * every hop of `safeOutboundFetch`, and throws UnsafeOutboundUrlError to refuse.
   */
  extraCheck?: (url: URL) => void;
}

/** True for a global unicast address (the only kind a webhook may target). */
export function isPublicIp(address: string): boolean {
  try {
    const parsed = ipaddr.parse(address);
    if (parsed.kind() === 'ipv6') {
      // Only global unicast 2000::/3 is a public IPv6 address. This also drops ::/96 (IPv4-compatible, e.g. ::7f00:1,
      // which a 6in4 / sit tunnel can route to the embedded IPv4 address) and every other ::/3 form, such as
      // ::1:0:7f00:1 and ::ffff:ffff:7f00:1, that ipaddr.js calls unicast.
      if (
        !(parsed as ipaddr.IPv6).match(ipaddr.parse('2000::') as ipaddr.IPv6, 3)
      )
        return false;
    }
    return parsed.range() === 'unicast';
  } catch {
    return false;
  }
}

export function normalizeHost(hostname: string): string {
  let host = hostname.toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  while (host.endsWith('.')) host = host.slice(0, -1);
  return host;
}

/**
 * Everything that can be checked without DNS: scheme, credentials, host blocklist, internal suffixes, IP literals.
 * Returns the parsed URL; throws UnsafeOutboundUrlError. Also used by the Zod schemas of the notification settings.
 */
export function checkOutboundUrl(
  raw: unknown,
  options: OutboundUrlOptions = {}
): URL {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048)
    throw new UnsafeOutboundUrlError('invalid-url');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new UnsafeOutboundUrlError('invalid-url');
  }
  if (url.protocol !== 'https:') throw new UnsafeOutboundUrlError('scheme');
  if (url.username || url.password)
    throw new UnsafeOutboundUrlError('credentials');
  const host = normalizeHost(url.hostname);
  if (!host) throw new UnsafeOutboundUrlError('invalid-url');
  if (options.allowedHosts && !options.allowedHosts.includes(host))
    throw new UnsafeOutboundUrlError('host-not-allowed');
  const blocked = (
    SECURITY_CONFIG.ssrfProtection.blockedHosts as readonly string[]
  ).map(h => normalizeHost(h));
  if (
    blocked.includes(host) ||
    host === 'localhost' ||
    INTERNAL_SUFFIXES.some(s => host.endsWith(s))
  )
    throw new UnsafeOutboundUrlError('blocked-host');
  if (isIP(host) && !isPublicIp(host))
    throw new UnsafeOutboundUrlError('blocked-address');
  // a name with no dot is an intranet name, not a public host
  if (!isIP(host) && !host.includes('.'))
    throw new UnsafeOutboundUrlError('blocked-host');
  options.extraCheck?.(url);
  return url;
}

/**
 * checkOutboundUrl, then resolve the name (once) and refuse it when ANY address is not global unicast.
 * Returns the URL and the validated addresses a connection must be pinned to.
 */
export async function resolveSafeOutboundUrl(
  raw: unknown,
  options: OutboundUrlOptions = {}
): Promise<{ url: URL; addresses: string[] }> {
  const url = checkOutboundUrl(raw, options);
  const host = normalizeHost(url.hostname);
  if (isIP(host)) return { url, addresses: [host] };
  const resolve =
    options.lookup ??
    ((name: string) => dnsLookup(name, { all: true, verbatim: true }));
  let addresses: Array<{ address: string }>;
  try {
    addresses = await resolve(host);
  } catch {
    throw new UnsafeOutboundUrlError('dns-failure');
  }
  if (addresses.length === 0) throw new UnsafeOutboundUrlError('dns-failure');
  if (addresses.some(a => !isPublicIp(a.address)))
    throw new UnsafeOutboundUrlError('blocked-address');
  return { url, addresses: addresses.map(a => a.address) };
}

/** resolveSafeOutboundUrl for callers that only need the verdict. */
export async function assertSafeOutboundUrl(
  raw: unknown,
  options: OutboundUrlOptions = {}
): Promise<URL> {
  return (await resolveSafeOutboundUrl(raw, options)).url;
}

/** Key of `init` that carries the validated addresses from safeOutboundFetch to the fetch that connects. */
export const PINNED_ADDRESSES = Symbol.for('ceviora.outbound.pinnedAddresses');

export type PinnedRequestInit = RequestInit & {
  [PINNED_ADDRESSES]?: readonly string[];
};

/** Statuses whose Response must have a null body (Response() throws on a body for these). 101 never gets here. */
export function isNullBodyStatus(status: number): boolean {
  return status === 204 || status === 205 || status === 304;
}

/** `promise`, but rejecting with `signal.reason` as soon as the signal aborts (the work itself is not cancelled). */
export function abortable<T>(
  promise: Promise<T>,
  signal: AbortSignal | null | undefined
): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      promise.catch(() => undefined);
      reject(signal.reason);
      return;
    }
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    const done = () => signal.removeEventListener('abort', onAbort);
    promise.then(
      value => {
        done();
        resolve(value);
      },
      error => {
        done();
        reject(error);
      }
    );
  });
}

/** Whole-request deadline of pinnedFetch (name resolution, connect, headers and body), on top of `init.signal`. */
export const PINNED_FETCH_TIMEOUT_MS = 30_000;

/** What fetch() throws for a network failure: callers classify it by `cause` (fetch-result.ts classifyFetchError). */
function fetchFailed(cause: unknown): TypeError {
  return new TypeError('fetch failed', { cause });
}

/** The validated addresses of this request: the ones safeOutboundFetch passed, or ONE resolution + validation here. */
async function resolvePinnedAddresses(
  url: URL,
  init: PinnedRequestInit | undefined
): Promise<readonly string[]> {
  if (url.protocol !== 'https:') throw new UnsafeOutboundUrlError('scheme');
  const given = init?.[PINNED_ADDRESSES];
  if (!given) return (await resolveSafeOutboundUrl(url.href)).addresses;
  if (given.length === 0) throw new UnsafeOutboundUrlError('dns-failure');
  if (given.some(a => !isPublicIp(a)))
    throw new UnsafeOutboundUrlError('blocked-address');
  return given;
}

/** string / Uint8Array / none; anything else (streams, FormData, ...) is refused. */
function encodeRequestBody(body: BodyInit | null | undefined) {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return Buffer.from(body);
  if (body instanceof Uint8Array) return Buffer.from(body);
  throw new TypeError('pinnedFetch: unsupported body type');
}

function buildHeaders(
  init: PinnedRequestInit | undefined,
  payload: Buffer | undefined
): Record<string, string> {
  const headers: Record<string, string> = {};
  new Headers(init?.headers).forEach((value, key) => {
    headers[key] = value;
  });
  headers['accept-encoding'] ??= 'gzip, deflate, br';
  if (payload) headers['content-length'] ??= String(payload.length);
  return headers;
}

/** node:https options: the socket is made by `lookup`, which answers from the pinned list only (no DNS query). */
function buildRequestOptions(
  url: URL,
  addresses: readonly string[],
  init: PinnedRequestInit | undefined,
  payload: Buffer | undefined
): RequestOptions {
  const host = normalizeHost(url.hostname);
  const pinned = addresses.map(address => ({ address, family: isIP(address) }));
  const lookup: LookupFunction = (_name, options, callback) => {
    if (options.all) callback(null, pinned);
    else callback(null, pinned[0]!.address, pinned[0]!.family);
  };
  return {
    host,
    port: url.port ? Number(url.port) : 443,
    path: `${url.pathname}${url.search}`,
    method: init?.method ?? 'GET',
    headers: buildHeaders(init, payload),
    // TLS: SNI and the certificate check use the name, not the pinned IP
    servername: isIP(host) ? undefined : host,
    // explicit: NODE_TLS_REJECT_UNAUTHORIZED=0 must not switch the certificate check off on this path
    rejectUnauthorized: true,
    lookup,
    agent: false,
  };
}

const ZLIB_OPTIONS = { finishFlush: zlibConstants.Z_SYNC_FLUSH };
const BROTLI_OPTIONS = { finishFlush: zlibConstants.BROTLI_OPERATION_FLUSH };

/** null: nothing to decode. Several or unknown codings are refused (fail closed), and a HEAD answer is not decoded. */
function decoderFor(
  encoding: string | undefined,
  method: string | undefined
): Transform | null {
  const coding = (encoding ?? '').trim().toLowerCase();
  if (coding === '' || coding === 'identity' || method === 'HEAD') return null;
  if (coding === 'gzip' || coding === 'x-gzip')
    return createGunzip(ZLIB_OPTIONS);
  if (coding === 'deflate') return createInflate(ZLIB_OPTIONS);
  if (coding === 'br') return createBrotliDecompress(BROTLI_OPTIONS);
  throw new TypeError('unsupported content-encoding');
}

/** Response() throws on a bad statusText; fetch() would not deliver it either, so it is dropped. */
function safeStatusText(text: string | undefined): string {
  return text && /^[\t\x20-\x7e\x80-\xff]*$/.test(text) ? text : '';
}

function copyHeaders(res: IncomingMessage, decoded: boolean): Headers {
  const headers = new Headers();
  for (const [key, values] of Object.entries(res.headersDistinct)) {
    if (decoded && (key === 'content-encoding' || key === 'content-length'))
      continue;
    for (const value of values ?? []) headers.append(key, value);
  }
  return headers;
}

/** Refuses the answers fetch() refuses: a status Response() cannot carry, or a 3xx under redirect: 'error'. */
function assertAcceptableStatus(
  status: number,
  init: PinnedRequestInit | undefined
): void {
  if (status < 200 || status > 599) throw new RangeError('invalid status');
  if (init?.redirect === 'error' && status >= 300 && status < 400)
    throw new TypeError('redirect mode is set to error');
}

/**
 * The (decoded) stream behind the body. A cut connection or a bad compressed stream is not left as node's
 * `Error('aborted')`: the read rejects with `signal.reason` once the signal fired, else `TypeError('terminated')` (what
 * fetch() gives), so callers classify it as a network failure. Destroying it closes the raw response too.
 */
function bodySource(
  res: IncomingMessage,
  decoder: Transform | null,
  signal: AbortSignal
): Readable {
  const out = new PassThrough();
  const fail = (cause: unknown) =>
    out.destroy(
      signal.aborted
        ? (signal.reason as Error)
        : new TypeError('terminated', { cause })
    );
  res.on('error', fail);
  res.on('close', () => {
    if (res.complete === false) fail(new Error('aborted'));
  });
  out.on('close', () => {
    res.destroy();
    decoder?.destroy();
  });
  if (decoder) {
    decoder.on('error', fail);
    res.pipe(decoder).pipe(out);
  } else res.pipe(out);
  return out;
}

/** The Response and the stream behind its body. Throws (before anything is read) on an answer fetch would refuse. */
function toFetchResponse(
  res: IncomingMessage,
  url: URL,
  init: PinnedRequestInit | undefined,
  signal: AbortSignal
): { response: Response; source: Readable } {
  const status = res.statusCode ?? 0;
  assertAcceptableStatus(status, init);
  const decoder = decoderFor(res.headers['content-encoding'], init?.method);
  const headers = copyHeaders(res, decoder !== null);
  const source = bodySource(res, decoder, signal);
  const nullBody = isNullBodyStatus(status);
  if (nullBody) source.destroy();
  const response = new Response(
    nullBody ? null : (Readable.toWeb(source) as ReadableStream),
    { status, statusText: safeStatusText(res.statusMessage), headers }
  );
  Object.defineProperty(response, 'url', { value: url.href });
  return { response, source };
}

/**
 * A fetch() that connects only to validated addresses. The addresses come from `init[PINNED_ADDRESSES]` (set by
 * safeOutboundFetch, which resolved the name once) or, called on its own, from one `resolveSafeOutboundUrl` here;
 * every address must be global unicast. The socket is made by node:https with a `lookup` that returns exactly those
 * addresses (no second DNS query); `servername` and the certificate check use the original host name. https only,
 * direct connection (no egress proxy: a proxy would resolve the name itself, and it could not be pinned). Never follows
 * a redirect (the 3xx is returned). Decodes gzip / deflate / br like fetch. Ends after PINNED_FETCH_TIMEOUT_MS or when
 * `init.signal` aborts (a response body being read is aborted with the reason). Network errors are
 * `TypeError('fetch failed', { cause })`. Body: string, Uint8Array or none; input: string or URL (not a Request).
 */
export async function pinnedFetch(
  input: string | URL,
  init?: PinnedRequestInit
): Promise<Response> {
  if (typeof input !== 'string' && !(input instanceof URL))
    throw new TypeError('pinnedFetch: a Request input is not supported');
  const url = new URL(input);
  const timeout = AbortSignal.timeout(PINNED_FETCH_TIMEOUT_MS);
  const signal = init?.signal
    ? AbortSignal.any([timeout, init.signal])
    : timeout;
  signal.throwIfAborted();
  // an abort (or the deadline) ends the wait for the resolver; the lookup itself finishes in the background
  const addresses = await abortable(resolvePinnedAddresses(url, init), signal);
  // the resolver may settle in the same tick as the abort: never go on to connect after it
  signal.throwIfAborted();
  const payload = encodeRequestBody(init?.body);
  const options = buildRequestOptions(url, addresses, init, payload);
  return sendPinned(options, payload, url, init, signal);
}

/** One request over node:https. Every path settles the promise: response, refusal, error, close, abort. */
function sendPinned(
  options: RequestOptions,
  payload: Buffer | undefined,
  url: URL,
  init: PinnedRequestInit | undefined,
  signal: AbortSignal
): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    let settled = false;
    let body: Readable | null = null;
    const finish = () => signal.removeEventListener('abort', onAbort);
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      finish();
      reject(error);
    };
    const req = httpsRequest(options, res => {
      try {
        const out = toFetchResponse(res, url, init, signal);
        body = out.source;
        body.once('close', finish);
        settled = true;
        resolve(out.response);
      } catch (cause) {
        res.destroy();
        fail(fetchFailed(cause));
      }
    });
    function onAbort() {
      // before the answer: reject with the reason; after it: the body read rejects with the reason
      if (body) body.destroy(signal.reason);
      fail(signal.reason);
      req.destroy();
    }
    signal.addEventListener('abort', onAbort, { once: true });
    req.on('error', error =>
      fail(signal.aborted ? signal.reason : fetchFailed(error))
    );
    // a close with no answer (a 101 / upgrade, or a peer that hangs up) must not leave the promise pending
    req.once('close', () =>
      fail(fetchFailed(new Error('connection closed before a response')))
    );
    req.end(payload);
  });
}

/**
 * Sends to a validated URL over pinnedFetch. Redirects are not followed by fetch: each Location is resolved against the current URL
 * and validated again (same options), at most MAX_OUTBOUND_REDIRECTS times. A 3xx without a Location is returned as is.
 */
export async function safeOutboundFetch(
  raw: string,
  init: RequestInit = {},
  options: OutboundUrlOptions & { fetchImpl?: typeof fetch } = {}
): Promise<Response> {
  const doFetch = options.fetchImpl ?? pinnedFetch;
  let current = raw;
  for (let hop = 0; hop <= MAX_OUTBOUND_REDIRECTS; hop++) {
    // one resolution per hop: the connection is pinned to exactly these addresses
    const { url, addresses } = await resolveSafeOutboundUrl(current, options);
    const response = await doFetch(url.toString(), {
      ...init,
      redirect: 'manual',
      [PINNED_ADDRESSES]: addresses,
    } as PinnedRequestInit);
    const location =
      response.status >= 300 && response.status < 400
        ? response.headers.get('location')
        : null;
    if (!location) return response;
    // the 3xx body is not read: release the connection before the next hop (or the refusal below)
    await response.body?.cancel().catch(() => undefined);
    try {
      current = new URL(location, url).toString();
    } catch {
      throw new UnsafeOutboundUrlError('invalid-url');
    }
  }
  throw new UnsafeOutboundUrlError('too-many-redirects');
}

export const SLACK_WEBHOOK_HOSTS = ['hooks.slack.com'] as const;

/** A Slack incoming-webhook URL: https://hooks.slack.com/services/... only. */
export function checkSlackWebhookUrl(raw: unknown): URL {
  const url = checkOutboundUrl(raw, { allowedHosts: SLACK_WEBHOOK_HOSTS });
  if (!url.pathname.startsWith('/services/'))
    throw new UnsafeOutboundUrlError('host-not-allowed');
  return url;
}
