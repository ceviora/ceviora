/**
 * Reading a body with a byte cap, shared by the RSS crawler, the vendor feed reader, the OSV source, the robots.txt gate and the request reader.
 * `readLimitedStream` is the single reading core; app/lib/http/read-limited-body.ts (request bodies) and
 * osv-source.ts build on it.
 * No Next.js imports: usable from the server bundle and the worker.
 */

type Cancellable = { cancel(): Promise<void> };

const cancelQuietly = (target: Cancellable) =>
  target.cancel().catch(() => undefined);

/** Whether a Content-Length (null: absent, unreadable: ignored) is over the cap. */
const declaresTooMuch = (declared: string | null, maxBytes: number) =>
  Number(declared ?? '0') > maxBytes;

/** Refuses a declared Content-Length over the cap before anything is read: cancels the body and throws. */
async function refuseDeclared(
  body: Cancellable | null,
  declared: string | null,
  maxBytes: number,
  onTooLarge: () => Error
): Promise<void> {
  if (!declaresTooMuch(declared, maxBytes)) return;
  if (body) await cancelQuietly(body);
  throw onTooLarge();
}

/**
 * The one reading core behind every capped read (feed responses, OSV, request bodies). A declared Content-Length over
 * the cap is refused before reading; otherwise the stream is read and cancelled as soon as the cap is passed (never
 * buffered past it). `onTooLarge` builds the error to throw. With `signal`, an abort cancels the stream and rejects
 * with `signal.reason` (a deadline for a slow sender); an already aborted signal rejects at once. The caller decides
 * what that means.
 */
export async function readLimitedStream(
  body: ReadableStream<Uint8Array> | null,
  declaredLength: string | null,
  maxBytes: number,
  onTooLarge: () => Error,
  signal?: AbortSignal
): Promise<Buffer> {
  let target: Cancellable | null = body;
  const abort = watchAbort(signal, () => target);
  try {
    abort.check();
    await refuseDeclared(body, declaredLength, maxBytes, onTooLarge);
    abort.check();
    if (!body) return Buffer.alloc(0);
    const reader = body.getReader();
    target = reader;
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      abort.check();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await cancelQuietly(reader);
        throw onTooLarge();
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  } finally {
    abort.dispose();
  }
}

/** One place for the optional signal: cancels the current target on abort; `check` throws the reason once aborted. */
function watchAbort(
  signal: AbortSignal | undefined,
  current: () => Cancellable | null
) {
  const onAbort = () => {
    const target = current();
    if (target) void cancelQuietly(target);
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  return {
    check: () => {
      if (!signal?.aborted) return;
      onAbort(); // an abort seen before the listener fired (already aborted on entry): still cancel
      signal.throwIfAborted();
    },
    dispose: () => signal?.removeEventListener('abort', onAbort),
  };
}

/** The body bytes of a fetched response, capped at `maxBytes` (see `readLimitedStream`). */
export async function readLimitedResponse(
  response: Response,
  maxBytes: number,
  onTooLarge: () => Error
): Promise<Buffer> {
  const declared = response.headers.get('content-length');
  if (!response.body) {
    // no stream to read (a bodyless or stubbed response): the declared and the buffered size are still checked
    await refuseDeclared(null, declared, maxBytes, onTooLarge);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) throw onTooLarge();
    return bytes;
  }
  return readLimitedStream(response.body, declared, maxBytes, onTooLarge);
}

/** The charset of a Content-Type header, or undefined. */
export function charsetOf(contentType: string | null): string | undefined {
  const match = /;\s*charset\s*=\s*"?([^";\s]+)"?/i.exec(contentType ?? '');
  return match?.[1];
}

/** Decode with the declared charset; an unknown or missing charset is read as UTF-8. */
export function decodeBody(
  bytes: Uint8Array,
  contentType: string | null
): string {
  const label = charsetOf(contentType);
  if (label) {
    try {
      return new TextDecoder(label).decode(bytes);
    } catch {
      // unknown label: UTF-8 below
    }
  }
  return new TextDecoder('utf-8').decode(bytes);
}

const XML_DTD = /<!\s*(DOCTYPE|ENTITY)/i;

/**
 * True when an XML text has a DTD or an entity declaration. Feeds do not need either; refusing them before parsing
 * means no external entity and no entity expansion (XXE, billion laughs) whatever the parser does.
 */
export function hasXmlDtd(xml: string): boolean {
  return XML_DTD.test(xml);
}
