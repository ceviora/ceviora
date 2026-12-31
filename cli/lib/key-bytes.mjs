// What a private key is once it is decoded: these formats carry their own length, so a body whose lengths all agree is a
// key whatever its text spells. Pure functions: no I/O, no dependencies.

/** Does `b` consist of exactly the length-prefixed strings that `count` says, from `at` to its end? */
function opensshLengths(b) {
  let at = 15; // "openssh-key-v1\0"
  const skip = () => {
    at = at + 4 <= b.length ? at + 4 + b.readUInt32BE(at) : Infinity;
  };
  skip(); // cipher
  skip(); // kdf
  skip(); // kdf options
  if (at + 4 > b.length) return false;
  const keys = b.readUInt32BE(at);
  at += 4;
  for (let i = 0; i < keys && at < b.length; i++) skip();
  skip(); // the private part
  // the tag of an AEAD cipher follows the private part
  return at === b.length || at + 16 === b.length;
}

function derLengths(b) {
  let size = b[1];
  let at = 2;
  if (size > 0x80 && size <= 0x84) {
    const bytes = size & 0x7f;
    if (b.length < 2 + bytes) return false;
    size = b.readUIntBE(2, bytes);
    at += bytes;
  } else if (size >= 0x80) return false;
  // INTEGER (a version), SEQUENCE (an encrypted key) or OBJECT IDENTIFIER (a TPM key)
  return at + size === b.length && [0x02, 0x30, 0x06].includes(b[at]);
}

function pgpLengths(b) {
  let at = 0;
  while (at < b.length) {
    const head = b[at++];
    const tag = head & 0x40 ? head & 0x3f : (head >> 2) & 0x0f;
    if (!(head & 0x80) || (at === 1 && tag !== 5)) return false; // 5: a secret key comes first
    let bytes;
    let size;
    if (head & 0x40) {
      const first = b[at];
      if (first < 192) [bytes, size] = [1, first];
      else if (first < 224)
        [bytes, size] = [2, ((first - 192) << 8) + (b[at + 1] ?? 0) + 192];
      else if (first === 255 && at + 5 <= b.length)
        [bytes, size] = [5, b.readUInt32BE(at + 1)];
      else return false;
    } else {
      bytes = [1, 2, 4, 0][head & 3];
      if (bytes === 0 || at + bytes > b.length) return false;
      size = b.readUIntBE(at, bytes);
    }
    at += bytes + size;
  }
  return at === b.length;
}

/**
 * The format of `b`, or null when the lengths inside it do not add up to its size. `b` is what stands behind a header
 * that says PRIVATE KEY: a public key or a certificate has lengths that agree as well, so this says nothing about bytes
 * that no header announces. Null is no proof that `b` is not a key: some formats have no lengths.
 */
export function classify(b) {
  if (b.toString('latin1', 0, 15) === 'openssh-key-v1\0')
    return opensshLengths(b) ? 'openssh' : null;
  if (b.readUInt32BE(0) === 0x3f6ff9eb)
    return b.readUInt32BE(4) === b.length ? 'ssh.com' : null;
  if (b[0] === 0x30) return derLengths(b) ? 'der' : null;
  return pgpLengths(b) ? 'openpgp' : null;
}
