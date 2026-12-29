// Reading an HTTP body with a size limit, for every answer the CLI reads (the Ceviora server in ceviora-check, the
// GitHub API in github-http.mjs): a hostile or broken server cannot fill the memory. One reader for both (PR-4a TDA-1).
// No dependencies.

export class BodyTooLargeError extends Error {
  constructor() {
    super('the answer is larger than the limit');
    this.name = 'BodyTooLargeError';
  }
}

const cancel = async target => {
  try {
    await target?.cancel();
  } catch {
    // the answer is refused either way
  }
};

/**
 * The body as text, never more than `maxBytes`. A declared `content-length` above the limit is refused before reading,
 * and the body is cancelled so the connection does not stay open; a body that grows past the limit is cancelled where it
 * crosses it. Throws `BodyTooLargeError` for both, and whatever reading the body throws otherwise.
 */
export async function readCapped(response, maxBytes) {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await cancel(response.body);
    throw new BodyTooLargeError();
  }
  if (!response.body?.getReader) {
    const text = await response.text();
    if (text.length > maxBytes) throw new BodyTooLargeError();
    return text;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let received = 0;
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > maxBytes) {
      await cancel(reader);
      throw new BodyTooLargeError();
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}
